// Messages name a variable and a reason, never a value.
export class PoppyConfigError extends Error {
  readonly variable: string;
  readonly reason: string;

  constructor(variable: string, reason: string) {
    super(`${variable} ${reason}`);
    this.name = "PoppyConfigError";
    this.variable = variable;
    this.reason = reason;
  }
}

export class PoppyNotConfiguredError extends Error {
  constructor() {
    super("Poppy is not configured");
    this.name = "PoppyNotConfiguredError";
  }
}

export class PoppySecretError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PoppySecretError";
  }
}
