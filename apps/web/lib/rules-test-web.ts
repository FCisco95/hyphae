import { readMemberLoginConfig } from "./member-login-server.js";

// The rules test on the web is off unless the flag is exactly "on". It also needs member sign-in.
export const rulesTestWebEnabled = (value: string | undefined): boolean => value === "on";

// For pages: the sign-in config when the test may be shown, otherwise null. The flag is checked
// first, so a page with the flag off never reads the host or anything else.
export async function readRulesTestWebConfig() {
  if (!rulesTestWebEnabled(process.env.RULES_TEST_WEB_ENABLED)) return null;
  return readMemberLoginConfig();
}
