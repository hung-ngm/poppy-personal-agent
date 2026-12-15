export type SignInFollowUp = {
  key: string;
  tool: "poppy_api_call" | "poppy_message";
  sentAt: string | null;
};
