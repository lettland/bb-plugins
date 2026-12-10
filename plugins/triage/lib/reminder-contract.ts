import type { PluginRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const reminderTag = "triage-reminders";
export const reminderContract = {
  reminderThreadIds: {
    input: z.null(),
    output: z.array(z.string()),
    tags: () => [reminderTag],
  },
} satisfies PluginRpcContract;
