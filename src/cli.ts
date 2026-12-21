import "dotenv/config";

interface Flags {
  to?: string;
  recipient?: string;
  goal?: string;
  onBehalfOf?: string;
  authority?: string;
  callMode?: string;
  fromNumber?: string;
  baseUrl?: string;
  help?: boolean;
}

function parseArgs(argv: string[]): Flags {
  const flags: Flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    const take = () => {
      i += 1;
      return next;
    };
    if (arg === "--help" || arg === "-h") flags.help = true;
    else if (arg === "--to" || arg === "--phone") flags.to = take();
    else if (arg === "--recipient" || arg === "--name") flags.recipient = take();
    else if (arg === "--goal") flags.goal = take();
    else if (arg === "--on-behalf-of") flags.onBehalfOf = take();
    else if (arg === "--authority") flags.authority = take();
    else if (arg === "--call-mode") flags.callMode = take();
    else if (arg === "--from") flags.fromNumber = take();
    else if (arg === "--base-url") flags.baseUrl = take();
    else throw new Error(`Unknown argument ${arg}`);
  }
  return flags;
}

function help(): void {
  console.log(`Place an outbound personal call through Grok Call Portal.

Usage:
  npm run call -- --to +15555550100 --recipient "Host Stand" \
    --goal "Ask if they have a table for 2 tonight at 7 PM"

Reads API_AUTH_TOKEN and PUBLIC_BASE_URL from the environment unless --base-url is set.
`);
}

async function main(): Promise<void> {
  const flags = parseArgs(process.argv.slice(2));
  if (flags.help || !flags.to || !flags.recipient || !flags.goal) {
    help();
    process.exit(flags.help ? 0 : 1);
  }
  const baseUrl = (flags.baseUrl || process.env.PUBLIC_BASE_URL || "http://127.0.0.1:43123").replace(/\/+$/, "");
  const token = process.env.API_AUTH_TOKEN ?? "";
  if (!token) {
    console.error("API_AUTH_TOKEN is required.");
    process.exit(1);
  }
  const response = await fetch(`${baseUrl}/personal-calls`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      to: flags.to,
      recipient: flags.recipient,
      goal: flags.goal,
      on_behalf_of: flags.onBehalfOf,
      authority: flags.authority,
      call_mode: flags.callMode,
      from_number: flags.fromNumber,
    }),
  });
  const text = await response.text();
  console.log(text);
  if (!response.ok) process.exit(1);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
