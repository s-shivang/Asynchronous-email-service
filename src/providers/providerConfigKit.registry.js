// Maps provider_code -> a "config kit" ({ validate, secretValueOf,
// mergeForUpdate }) for provider-specific config validation/merge/secret
// extraction. Mirrors provider.registry.js and providerWebhook.registry.js's
// established shape: a provider_code-keyed map is how this codebase avoids
// `if (providerCode === "smtp") ... else if (providerCode === "resend")`
// conditionals in business logic (providerConfig.service.js,
// smtpEmailExecutor.js) -- every such conditional lives in exactly one
// place, this file, and adding a provider means adding one map entry here,
// never touching the services that consume it.
const smtpConfigKit = require("./smtp/smtp.configKit");
const resendConfigKit = require("./resend/resend.configKit");

const KITS = new Map([
    ["smtp", smtpConfigKit],
    ["resend", resendConfigKit],
]);

/** @returns {{ validate: Function, secretValueOf: Function, mergeForUpdate: Function }|null} */
const resolveConfigKit = (providerCode) => KITS.get(providerCode) || null;

module.exports = { resolveConfigKit };
