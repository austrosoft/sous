export interface Push {
  /** Sent as a header, so plain ASCII only. Put names people typed in the body. */
  title: string;
  body: string;
}

export type Notifier = (push: Push) => Promise<boolean>;

export interface NotifyOptions {
  /** An ntfy topic URL, or any webhook that takes a text body. */
  url: string;
  /** For a protected ntfy topic. */
  token?: string;
  /** Opened when the notification is tapped. */
  clickUrl?: string;
  retryDelayMs?: number;
}

const ATTEMPTS = 3;

/** One plain-text POST per push, retried briefly. Never throws; resolves to whether it was sent. */
export function createNotifier({ url, token, clickUrl, retryDelayMs = 2000 }: NotifyOptions): Notifier {
  return async ({ title, body }) => {
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: {
            Title: title.replace(/[^\x20-\x7e]/g, ""),
            Tags: "alarm_clock",
            Priority: "5",
            ...(clickUrl ? { Click: clickUrl } : {}),
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body,
          signal: AbortSignal.timeout(10_000),
        });
        if (res.ok) return true;
        console.error(`Push failed: HTTP ${res.status} (try ${attempt})`);
      } catch (err) {
        // Not the whole error: it can carry the topic URL, which is a secret.
        console.error(`Push failed: ${err instanceof Error ? err.name : "error"} (try ${attempt})`);
      }
      if (attempt < ATTEMPTS) await new Promise((r) => setTimeout(r, retryDelayMs));
    }
    return false;
  };
}
