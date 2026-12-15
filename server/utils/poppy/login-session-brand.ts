declare const loginSession: unique symbol;

export type LoginSessionUserId = string & { readonly [loginSession]: true };
