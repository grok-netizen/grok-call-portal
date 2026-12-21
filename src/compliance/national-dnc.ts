export type NationalDncResult =
  | { status: "clear"; source: string }
  | { status: "listed"; source: string }
  | { status: "unavailable"; source: string; message: string };

/**
 * DNC_TEST_ALLOWLIST: the source stored on a lead call whose national lookup was skipped because its number is one of
 * The owner's own test numbers. No scrubber gives it: the scrubber is not asked.
 */
export const DNC_TEST_ALLOWLIST_SOURCE = "dnc_test_allowlist";

export interface NationalDncScrubber {
  readonly name: string;
  scrub(phoneE164: string): Promise<NationalDncResult>;
}

export function createNationalDncScrubber(options: {
  mode: "off" | "fail_closed" | "http";
  webhookUrl: string;
  webhookToken: string;
  fetchImpl?: typeof fetch;
}): NationalDncScrubber {
  if (options.mode === "off") {
    return {
      name: "off",
      async scrub() {
        return { status: "clear", source: "national_dnc_disabled" };
      },
    };
  }
  if (options.mode === "fail_closed") {
    return {
      name: "fail_closed",
      async scrub() {
        return {
          status: "unavailable",
          source: "fail_closed",
          message:
            "National DNC scrubbing is not configured. Set NATIONAL_DNC_MODE=http with a scrubber webhook, or NATIONAL_DNC_MODE=off only when calling your own test phone.",
        };
      },
    };
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    name: "http",
    async scrub(phoneE164: string): Promise<NationalDncResult> {
      try {
        const response = await fetchImpl(options.webhookUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(options.webhookToken ? { authorization: `Bearer ${options.webhookToken}` } : {}),
          },
          body: JSON.stringify({ phone: phoneE164 }),
          signal: AbortSignal.timeout(8000),
        });
        if (!response.ok) {
          return {
            status: "unavailable",
            source: "http",
            message: `National DNC scrubber returned HTTP ${response.status}. The call was not placed.`,
          };
        }
        const body = (await response.json()) as { listed?: unknown; onNationalDnc?: unknown };
        const listed = body.listed === true || body.onNationalDnc === true;
        const clear = body.listed === false || body.onNationalDnc === false;
        if (listed) return { status: "listed", source: "http" };
        if (clear) return { status: "clear", source: "http" };
        return {
          status: "unavailable",
          source: "http",
          message: "National DNC scrubber response did not include listed: true or false.",
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : "request failed";
        return {
          status: "unavailable",
          source: "http",
          message: `National DNC scrubber could not be reached (${message}). The call was not placed.`,
        };
      }
    },
  };
}
