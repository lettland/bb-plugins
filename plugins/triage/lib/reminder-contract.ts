import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const reminderTag = "triage-reminders";
export const reminderContract = defineRpcContract({
  reminderThreadIds: {
    input: z.null(),
    output: z.array(z.string()),
    tags: () => [reminderTag],
  },
});
