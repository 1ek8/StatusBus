import {z} from "zod";

export const AuthInput = z.object({
    username: z.string(),
    password: z.string()
})

export const SignupInput = z.object({
    username: z.string().trim().min(1).max(50),
    password: z.string().min(8).max(72),
    name: z.string().trim().max(80).optional(),
    email: z.string().trim().email().max(254).optional(),
})

export const ProfileUpdateInput = z.object({
    name: z.string().trim().max(80).nullable().optional(),
    username: z.string().trim().min(3).max(50).optional(),
    email: z.union([z.string().trim().email().max(254), z.null()]).optional(),
})

export const ChangePasswordInput = z.object({
    currentPassword: z.string().min(1),
    newPassword: z.string().min(8).max(72),
})

export const DeleteAccountInput = z.object({
    password: z.string().min(1),
})

export const WebsiteInput = z.object({
    url: z.string().trim().min(1).max(2048)
})

export const MonitoringTickInput = z.object({
    website_id: z.string().uuid(),
    region_id: z.string(),
    rt_ms: z.number().int().min(0),
    status: z.enum(["Up", "Down"])
})
