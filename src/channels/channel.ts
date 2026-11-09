export type WaCreds = { phoneNumberId: string; accessToken: string };

export type SendResult = { ok: true; wamid: string } | { ok: false; permanent: boolean; error: string };

export interface Channel {
  sendText(creds: WaCreds, to: string, body: string): Promise<SendResult>;
  sendTemplate(creds: WaCreds, to: string, name: string, language: string, params: string[]): Promise<SendResult>;
}
