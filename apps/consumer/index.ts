import { xAck, xReadGroup, xGroupCreate, xAutoClaim } from "redisq/client"
// import { prismaClient } from "store/client";
import axios from "axios"
import type { MessageType, StreamEntry } from "shared-types"

const API_URL = process.env.API_URL || "http://api:3001";
const internalHeaders = { "x-internal-key": process.env.INTERNAL_KEY };
const REGION_ID = process.env.REGION_ID!;
const CONSUMER_ID = process.env.CONSUMER_ID!;
const CONSUMER_POLL_MS = (parseInt(process.env.CONSUMER_POLL_SEC || "60", 10)) * 1000;
const CONSUMER_RECLAIM_MS = (parseInt(process.env.CONSUMER_RECLAIM_INTERVAL_SEC || "300", 10)) * 1000;
// Skip jobs older than 2x the producer interval (default 300s). A long outage
// leaves one job per website per cycle in the stream; replaying hours of them
// would hammer the same URLs (and can trip anti-DDoS) for no historical value,
// because ticks are stamped at probe time anyway. With a 600s threshold at most
// the last 2 cycles per website are actually re-probed.
const JOB_MAX_AGE_MS = (parseInt(process.env.JOB_MAX_AGE_SEC || "600", 10)) * 1000;

// Redis stream IDs are "<millisecondsTime>-<sequence>"; the first part is the
// enqueue time. Returns the age in ms, or null if the id is malformed.
function streamIdAgeMs(id: string): number | null {
    const enqueuedMs = Number(id.split("-")[0]);
    return Number.isFinite(enqueuedMs) ? Date.now() - enqueuedMs : null;
}

if (!REGION_ID) {
    throw new Error("Region not provided");
}

if (!CONSUMER_ID) {
    throw new Error("Consumer not provided");
}

class WebsiteListConsumer{
    private isRunning = false

    async start() {
        if(this.isRunning){
            console.log('Consumer already running')
            return
        }

        this.isRunning = true
        console.log(`Starting Consumer ID: ${CONSUMER_ID} . . .`)

        await this.initializeConsumerGroup()
        this.processLoop()
    }

    async stop(){
        console.log(`Stopping Consumer ID: ${CONSUMER_ID} . . .`)
        this.isRunning = false
    }

    private async initializeConsumerGroup() {
        try {
            await xGroupCreate(REGION_ID, "0")
            console.log(`Consumer group ${REGION_ID} ready`)
        } catch (error) {
            console.log(`Consumer group ${REGION_ID} already exists or error:`, error)
        }
    }

    private async processLoop() { 
        let lastReclaim = 0
        while(this.isRunning){
            try {
                const now = Date.now()
                if (now - lastReclaim >= CONSUMER_RECLAIM_MS) {
                    lastReclaim = now
                    const stalled = await xAutoClaim(REGION_ID, CONSUMER_ID)
                    if (stalled.length > 0) {
                        console.log(`Reclaiming ${stalled.length} stalled messages`)
                        await this.jobProcessor(stalled)
                    }
                }

                const responses = await xReadGroup(REGION_ID, CONSUMER_ID)

                if(responses.length > 0){
                    console.log(`Processing ${responses.length} monitoring jobs`)
                    await this.jobProcessor(responses)
                    // const promisesArray = responses.map(async ({ id, message }) => await fetchWebsite(id, message.url, message.id))        
                    // await Promise.all(promisesArray)
                } else {
                    // sleep between idle polls to stay within the Redis command budget
                    await new Promise(resolve => setTimeout(resolve, CONSUMER_POLL_MS))
                }
            }
            // } catch (error) {
            //     console.log("Loop Error")
            //     if (error instanceof Error) {
            //         console.error("Error Message:", error.message);
            //         console.error("Stack:", error.stack);
            //     }
            //     await new Promise(resolve => setTimeout(resolve, 5000))
            // } 
            catch (error) {
                try {
                    console.error("Loop Error stringified:", JSON.stringify(error));
                } catch {
                    console.error("Loop Error Raw:", error);
                }
            }
        }
    }

    private async jobProcessor(messages: StreamEntry<MessageType>[]) {
        const fresh: StreamEntry<MessageType>[] = [];
        let skipped = 0;

        for (const msg of messages) {
            const ageMs = streamIdAgeMs(msg.id);
            if (ageMs !== null && ageMs > JOB_MAX_AGE_MS) {
                try {
                    await xAck(REGION_ID, msg.id);
                } catch (ackError) {
                    console.log("couldnt ack stale message with ID : ", msg.id);
                    console.log(ackError);
                }
                skipped++;
                continue;
            }
            fresh.push(msg);
        }

        if (skipped > 0) {
            console.log(`Skipped ${skipped} stale job(s) older than ${Math.round(JOB_MAX_AGE_MS / 1000)}s (acked, no probe)`);
        }

        if (fresh.length > 0) {
            const promisesArray = fresh.map(async ({ id, message }) => await this.fetchWebsite(id, message.url, message.id))
            await Promise.all(promisesArray)
        }
    }

    private async fetchWebsite(id: string, messageUrl: string, websiteId: string) {
        // const website = await prismaClient.website.findUnique({
        //     where: { id: websiteId },
        // });

        // 2. If it doesn't exist, log it, acknowledge the message, and stop processing
        let startTime = Date.now()
        
        // if (!website) {
        //     console.warn(`Website with ID ${websiteId} not found in database. Skipping tick creation.`);
        //     await xAck(REGION_ID, id);
        //     return;
        // }

        await axios.get(messageUrl, { timeout: 10_000 })
            .then(async () => {
                await axios.post(`${API_URL}/monitoring/tick`, {
                website_id: websiteId,
                region_id: REGION_ID,
                rt_ms: Date.now() - startTime,
                status: "Up",
                }, { headers: internalHeaders });
                console.log('Event ID (success) : ', id)
            }).catch(async () => {
                await axios.post(`${API_URL}/monitoring/tick`, {
                website_id: websiteId,
                region_id: REGION_ID,
                rt_ms: Date.now() - startTime,
                status: "Down",
                }, { headers: internalHeaders });
                console.log('Event ID (fail) : ', id)
            }).finally(async () => {
                try {
                    await xAck(REGION_ID, id)
                } catch (ackError) {
                    console.log("couldnt ack the message with ID : ", id)
                    console.log(ackError)
                }
            })
    }
}

const consumer = new WebsiteListConsumer()

process.on('SIGINT', async () => {
    console.log('Received SIGINT, shutting down gracefully...')
    await consumer.stop()
    process.exit(0)
})

process.on('SIGTERM', async () => {
    console.log('Received SIGTERM, shutting down gracefully...')
    await consumer.stop()
    process.exit(0)
})

consumer.start()