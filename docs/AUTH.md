# Provider-defined sign-in forms

An `auth@1` provider chooses the fields and verifies the answers. The UI chooses
the layout, controls, loading states and error presentation. Core transports
scope calls. The SDK exports the [types](../packages/sdk/src/scopes/auth.ts)
and [form helpers](../packages/sdk/src/auth-form.ts).

## Discovery

Declare `"want": ["auth@1"]` in a UI plugin's manifest, or use `require` if the
plugin cannot run without authentication. Enumerate
`context.scopes.providers("auth@1")` and call `describe` on each named provider.
Use the registry name to route calls and the returned label for display.
A single credentials provider can go straight to the form. With several
providers, let the user choose. With none, show a setup message.

The local account provider advertises this form. It also returns legacy
`fields` for existing clients.

```ts
const local: AuthProviderInfo = {
  id: "localauth",
  label: "Local account",
  flow: "credentials",
  form: {
    fields: [
      { id: "username", type: "text", label: "Username", autocomplete: "username", required: true },
      { id: "password", type: "secret", label: "Password", autocomplete: "current-password", required: true },
    ],
    submitLabel: "Sign in",
  },
};
```

## Rendering a challenge

1. Call `beginLogin` on the chosen provider. Keep the challenge ID, expiry
   (Unix milliseconds) and provider bound to the same browser attempt. Use
   the same `context.scopes.as(attemptId)` handle for all calls in the attempt,
   with a fresh opaque server-generated ID.
2. For `credentials`, call `getAuthForm(info, challenge)`. A challenge form
   takes precedence over the one from `describe()`. The helper can also read
   the old `{ name, label, secret? }[]` fields as required inputs. It throws
   for an invalid form. If a credentials challenge has no usable form, show
   the provider as unavailable.
3. For `redirect`, use `authorizeUrl`. For `device_code`, show `userCode` and
   `verificationUri`. Keep the provider's existing callback or polling protocol.
   The helper returns `undefined` for these and other non-credentials flows.
4. Render the fields in order. Use optional `title`, `description` and
   `submitLabel` as plain text. Use “Sign in” as the default submit label.
   Providers cannot supply HTML, scripts, styles, submission URLs, initial
   values or defaults.

| Field type | Control | Hints |
| --- | --- | --- |
| `text` | Single-line input | `username`, `email` or `off` |
| `email` | Email input | `email`, `username` or `off` |
| `secret` | Masked input | `current-password`, `one-time-code` or `off` |
| `select` | Single choice | Render `options[].label` and submit `options[].value` |

Each field has a unique `id`, a `label`, optional `description` and optional
`required` flag (default false). IDs use ASCII letters, digits, dots,
underscores and hyphens. Object prototype keys and `prototype` are reserved.
Generate DOM IDs locally and treat field IDs as opaque payload keys.
Labels, descriptions and option labels are text even when they contain markup.

## Submission and additional steps

Submit only the current step, with a flat map of strings keyed by field ID.
Keep leading zeros and spaces. Optional inputs may be omitted or empty.
`assertAuthForm(form)` checks the public schema. `isAuthFormPayload(form, payload)`
checks keys, string values, required fields and select choices. Providers
must also validate submissions and verify the credentials independently.

This example runs in the UI server with an active credentials challenge.
The UI server owns the provider and challenge selection.

```ts
import { getAuthForm, isAuthFormPayload } from "@windline/sdk";
import type {
  AuthProviderInfo, BeginLoginResult, CompleteLoginResult, LoginContinuation, ScopesHandle,
} from "@windline/sdk";

async function submit(
  auth: ScopesHandle, provider: string, info: AuthProviderInfo,
  step: BeginLoginResult | LoginContinuation, payload: unknown,
) {
  const form = getAuthForm(info, step);
  if (!form || Date.now() >= step.expiresAt || !isAuthFormPayload(form, payload)) {
    throw new Error("Invalid sign-in attempt.");
  }
  const result = await auth.call("auth@1", provider, "completeLogin", {
    challengeId: step.challengeId, payload,
  }) as CompleteLoginResult;
  if (result.status === "continue") {
    // Keep the new challenge on the server. Send only its validated form to the UI.
    return { step: result, form: getAuthForm(info, result) };
  }
  // Server only. Verify the token before creating a browser session.
  return { login: result };
}
```

A provider needing another answer returns a fresh, short-lived challenge
with a complete replacement form. For example, after verifying a password
it could return the following object.

```ts
const verification: LoginContinuation = {
  status: "continue",
  flow: "credentials",
  challengeId: crypto.randomUUID(),
  expiresAt: Date.now() + 120_000,
  form: {
    title: "Enter your verification code",
    fields: [{ id: "code", type: "secret", label: "Code", autocomplete: "one-time-code", required: true }],
    submitLabel: "Verify",
  },
};
```

Store intermediate verification state in the provider, bound to the caller
and the fresh challenge ID. Consume each challenge once. Clear previous
inputs and submit the new step directly to `completeLogin`. Calling
`beginLogin` again starts over. A continuation carries no token. Only after
the last check may the provider [mint a login](PLUGINS.md#provider-logins-and-sign-out).

Existing successful `LoginResult` objects remain valid. The optional success
status is `"authenticated"`. Consumers must now narrow `CompleteLoginResult`
before reading the token. Treat failures generically and restart an expired
or failed attempt. Keep credentials out of URLs, logs, drafts, settings,
events and browser storage. Keep raw tokens on the UI server and verify them
on subsequent requests so revocation takes effect.
