import { z } from "zod";

// Transport-boundary schemas for the sign-in / sign-up forms. Better
// Auth enforces its own rules server-side (an 8-character minimum
// password by default); these keep obviously malformed input local.
const email = z.email().max(254);
const password = z.string().min(8).max(128);

export const signInSchema = z.object({ email, password });

export const signUpSchema = signInSchema.extend({
  name: z.string().trim().min(1).max(64),
});

export const inviteMemberSchema = z.object({
  email,
  role: z.enum(["member", "admin"]),
});

export const createWorkspaceSchema = z.object({
  name: z.string().trim().min(1).max(64),
});
