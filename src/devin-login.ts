import { runAcpLogin } from "./acp-login.js";
import { checkDevinConfigSource, devinConfigSourceRefusal } from "./devin-config-source.js";
import { DEVIN_DEFAULT_HOLD_MS, DEVIN_DEFAULT_MESSAGE_MS, DEVIN_MAX_MESSAGE_CALLS, DEVIN_TERMS_NOTICE_ID } from "./devin-contract.js";
import { devinErrorReply } from "./devin-errors.js";
import { checkDevinState, withDevinCommandFolders } from "./devin-workspace.js";
import type { LoginDeps } from "./login.js";
import { err } from "./result.js";

const notice = [
  "This route is experimental. A change in the Devin CLI can stop a chat at any time.",
  "Subswitch runs your own unmodified Devin CLI.",
  "Cognition does not say if this use is permitted. Two clauses can apply:",
  'Platform Terms 2.3(iii) forbids to "use the Services to create or develop any competing products or services".',
  'The Acceptable Use Policy forbids use "as a part of any effort to compete with us or build a competitive product".',
  "Cognition can suspend or end your access without notice. The risk stays with your Devin account.",
  "The full Claude Code request text, CLAUDE.md files, tool descriptions and tool results go to Cognition through Devin.",
  `All tool results of one reply must come back in about ${DEVIN_DEFAULT_HOLD_MS / 1_000} s by default. This time includes each permission prompt. Subagents and long builds often take longer.`,
  `One message can run for at most ${DEVIN_DEFAULT_MESSAGE_MS / 60_000} minutes and at most ${DEVIN_MAX_MESSAGE_CALLS} tool calls. Then the Devin conversation ends.`,
  "These two times are defaults.",
  "Extra usage and auto-reload on your account can cost money. Subswitch can not see them.",
  "A new Devin CLI version can change a control before Subswitch tests it.",
  "https://cognition.com/legal/platform-terms-of-service",
  "https://cognition.com/aup",
].join("\n");

export const runDevinLogin = (flags: ReadonlySet<string>, deps: LoginDeps): Promise<number> => {
  const { devin } = deps;
  const unavailable = devinErrorReply({ code: "controls_unavailable" }).text;
  return runAcpLogin(flags, deps, {
    notice,
    question: "Accept these terms and turn on the Devin route? Type yes to continue.",
    configName: "Devin",
    configBlock: { devin: { enabled: true, termsNotice: DEVIN_TERMS_NOTICE_ID } },
    preflight: {
      source: { check: checkDevinConfigSource, refusal: devinConfigSourceRefusal },
      check: () => {
        if (devin === undefined) return err(unavailable);
        const checked = checkDevinState(devin.stateDir);
        return checked.ok ? checked : err(devinErrorReply(checked.error).text);
      },
    },
    checkVersion: async ({ providers }) => {
      if (devin === undefined) return err(unavailable);
      const runner = devin.runner(providers.devin.binaryPath);
      const result = await withDevinCommandFolders(devin.stateDir, folders => runner.checkVersion(folders));
      return result.ok ? result : err(devinErrorReply(result.error).text);
    },
    closingLines: (binary, version) => [
      `Devin: ${binary} (${version})`,
      "Subswitch did not check the Devin sign-in. If necessary, run `devin auth login`.",
      "`subswitch models` does not know which models the account offers.",
      "Run `subswitch doctor` to check the route.",
      "A relay that loads this file turns the route on at its next reload.",
    ],
  });
};
