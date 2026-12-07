
import { and, eq, not } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import {
  CallSessionParticipantLeftEvent,
  CallSessionStartedEvent,
} from "@stream-io/node-sdk";

import { db } from "@/db";
import { agents, meetings } from "@/db/schema";
import { streamVideo } from "@/lib/stream-video";

type WebhookPayload = {
  type?: unknown;
  call?: {
    custom?: {
      meetingId?: unknown;
    };
  };
  call_cid?: unknown;
};

export async function POST(req: NextRequest) {
  const signature = req.headers.get("x-signature");
  const apiKey = req.headers.get("x-api-key");

  if (!signature || !apiKey) {
    console.error("[webhook] missing required headers", {
      hasSignature: Boolean(signature),
      hasApiKey: Boolean(apiKey),
    });

    return NextResponse.json(
      { error: "Missing signature or API key" },
      { status: 400 },
    );
  }

  if (apiKey !== process.env.NEXT_PUBLIC_STREAM_VIDEO_API_KEY) {
    console.error("[webhook] Stream API key mismatch");

    return NextResponse.json(
      { error: "API key mismatch" },
      { status: 401 },
    );
  }

  const body = await req.text();

  try {
    streamVideo.verifyAndParseWebhook(body, signature);
  } catch (error) {
    console.error("[webhook] signature verification failed:", error);

    return NextResponse.json(
      { error: "Invalid signature" },
      { status: 401 },
    );
  }

  let payload: WebhookPayload;

  try {
    payload = JSON.parse(body) as WebhookPayload;
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON" },
      { status: 400 },
    );
  }

  console.log("[webhook] verified event:", payload.type);

  try {
    if (payload.type === "call.session_started") {
      const event = payload as CallSessionStartedEvent;
      const meetingId = event.call.custom?.meetingId;

      if (typeof meetingId !== "string" || !meetingId) {
        console.error("[webhook] meetingId missing from call.custom");

        return NextResponse.json(
          { error: "Missing meetingId" },
          { status: 400 },
        );
      }

      const [meeting] = await db
        .select()
        .from(meetings)
        .where(
          and(
            eq(meetings.id, meetingId),
            not(eq(meetings.status, "completed")),
            not(eq(meetings.status, "active")),
            not(eq(meetings.status, "cancelled")),
            not(eq(meetings.status, "processing")),
          ),
        );

      if (!meeting) {
        console.log(
          "[webhook] meeting missing or already handled:",
          meetingId,
        );

        return NextResponse.json({
          status: "meeting already handled",
        });
      }

      const [agent] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, meeting.agentId));

      if (!agent) {
        console.error("[webhook] agent not found:", meeting.agentId);

        return NextResponse.json(
          { error: "Agent not found" },
          { status: 404 },
        );
      }

      const openAiApiKey = process.env.OPENAI_API_KEY;

      if (!openAiApiKey) {
        throw new Error("OPENAI_API_KEY is not configured");
      }

      console.log("[webhook] connecting OpenAI agent:", agent.id);

      const call = streamVideo.video.call("default", meetingId);

      const realtimeClient = await streamVideo.video.connectOpenAi({
        call,
        openAiApiKey,
        agentUserId: agent.id,
      });

      await realtimeClient.updateSession({
        instructions: agent.instructions,
      });

      await db
        .update(meetings)
        .set({
          status: "active",
          startedAt: new Date(),
        })
        .where(eq(meetings.id, meeting.id));

      console.log("[webhook] OpenAI agent connected:", agent.id);
    } else if (payload.type === "call.session_participant_left") {
      const event = payload as CallSessionParticipantLeftEvent;
      const meetingId = event.call_cid.split(":")[1];

      if (!meetingId) {
        return NextResponse.json(
          { error: "Missing meetingId" },
          { status: 400 },
        );
      }

      console.log(
        "[webhook] participant left; ending call:",
        meetingId,
      );

      const call = streamVideo.video.call("default", meetingId);
      await call.end();
    }

    return NextResponse.json({ status: "ok" });
  } catch (error: unknown) {
    console.error("[webhook] event processing failed:", error);

    return NextResponse.json(
      { error: "Webhook event processing failed" },
      { status: 500 },
    );
  }
}
