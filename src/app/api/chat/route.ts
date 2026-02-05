import { spawn } from "child_process";

export const maxDuration = 300;

export async function POST(req: Request) {
  const { message, sessionId } = await req.json();

  const args = [
    "--dangerously-skip-permissions",
    "-p",
    message,
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
  ];
  if (sessionId) {
    args.push("--resume", sessionId);
  }

  // Build a clean environment without Claude-specific vars
  // that would cause the child to try connecting to a parent session
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      value !== undefined &&
      !key.startsWith("CLAUDE") &&
      key !== "NODE_CHANNEL_FD"
    ) {
      env[key] = value;
    }
  }
  env.FORCE_COLOR = "0";

  const proc = spawn("claude", args, {
    env: env as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    start(controller) {
      let buffer = "";
      let sentSessionId = false;

      proc.stdout.on("data", (chunk: Buffer) => {
        buffer += chunk.toString();
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const event = JSON.parse(line);

            // Send session_id once from the init event
            if (event.session_id && !sentSessionId) {
              sentSessionId = true;
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ sessionId: event.session_id })}\n\n`
                )
              );
            }

            // Streaming text deltas (wrapped in stream_event)
            if (event.type === "stream_event") {
              const inner = event.event;
              if (
                inner.type === "content_block_delta" &&
                inner.delta?.type === "text_delta"
              ) {
                controller.enqueue(
                  encoder.encode(
                    `data: ${JSON.stringify({ text: inner.delta.text })}\n\n`
                  )
                );
              }
            }

            // Result event (final)
            if (event.type === "result") {
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    done: true,
                    sessionId: event.session_id,
                    cost: event.total_cost_usd,
                    duration: event.duration_ms,
                  })}\n\n`
                )
              );
            }
          } catch {
            // skip non-JSON lines
          }
        }
      });

      proc.stderr.on("data", (chunk: Buffer) => {
        const text = chunk.toString();
        if (text.trim()) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ stderr: text.trim() })}\n\n`
            )
          );
        }
      });

      proc.on("close", (code) => {
        if (code !== 0) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                error: `claude exited with code ${code}`,
              })}\n\n`
            )
          );
        }
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      });

      proc.on("error", (err) => {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ error: err.message })}\n\n`
          )
        );
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      });
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}
