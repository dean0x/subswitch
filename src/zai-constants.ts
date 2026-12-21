export const ZAI_DISPLAY_NAME = "Z.ai";
export const ZAI_REGION_TABLE = {
  international: { apiHost: "api.z.ai", baseUrl: "https://api.z.ai/api/anthropic" },
} as const;
export const ZAI_TERMS_URL = "https://docs.z.ai/legal-agreement/subscription-terms";
export const ZAI_TERMS_NOTICE = "GLM Coding Plan quota is for officially supported tools. " +
  "Subswitch is a local relay that the terms do not name. Z.ai can restrict your Coding Plan benefits or ban your account. " +
  "Subswitch does not hide itself. A Standard key can charge your Z.ai balance. " +
  `Subswitch cannot tell a Standard key from a Coding Plan key. See section 4.2: ${ZAI_TERMS_URL}.`;
export const ZAI_LOGIN_COMMAND = "`subswitch login zai`";
export const ZAI_OPT_IN_HINT = `Run ${ZAI_LOGIN_COMMAND}.`;
