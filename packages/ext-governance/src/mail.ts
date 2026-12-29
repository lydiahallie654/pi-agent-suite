import { defineExtension } from "@earendil-works/pi-durable";
import type { Extension } from "@earendil-works/pi-durable";
import { arr, obj, str } from "@earendil-works/pi-schema";
import { createTransport } from "nodemailer";
import { externalTool } from "./durable-adapter.ts";
import type { Vault } from "./vault.ts";

export type MailOptions = {
	readonly host: string;
	readonly port: number;
	/** `tls` from the first byte (port 465), `starttls` (587), or `none`, for a relay on this machine only. */
	readonly security: "tls" | "starttls" | "none";
	readonly from: string;
	readonly user: string;
	/** A handle, `vault://name`. */
	readonly password: string;
};

/** The `send_mail` tool. Every message waits for approval. */
export function createMail(vault: Vault, { host, port, security, from, user, password }: MailOptions): Extension {
	return defineExtension({
		name: "suite-mail",
		tools: [
			externalTool({
				name: "send_mail",
				description: "Send a plain text email from the user's address. It leaves only after the user approves it.",
				level: "L2",
				parameters: obj({
					// As for `<input type="email">`: plain ASCII, so the person who approves sees exactly where it goes.
					to: arr(str({ pattern: "^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9.-]+$" }), { minItems: 1 }),
					subject: str(),
					body: str(),
				}),
				preview: ({ to, subject, body }) => `发邮件给 ${to.join("、")}\n主题：${subject}\n\n${body}`,
				execute: async ({ to, subject, body }, _api, { abortSignal }) => {
					const transport = createTransport({
						host,
						port,
						secure: security === "tls",
						requireTLS: security === "starttls",
						ignoreTLS: security === "none",
						auth: { user, pass: vault.reveal(password) },
					});
					let out = false;
					transport.use("stream", ({ message }, next) => {
						message.processFunc((mail) => mail.once("end", () => (out = true)));
						next();
					});
					const { accepted, rejected } = await transport.sendMail({ from, to, subject, text: body, signal: abortSignal }).catch((error) => {
						if (out && !error.responseCode) error.message += ". The whole mail was handed over, but the mail server did not answer: it may have left.";
						throw error;
					});
					// The server takes a message as soon as it takes one of its recipients.
					return { output: [{ type: "text", text: `Sent to ${accepted.join(", ")}${rejected.length > 0 ? `. Refused by the mail server: ${rejected.join(", ")}` : ""}` }] };
				},
			}),
		],
	});
}
