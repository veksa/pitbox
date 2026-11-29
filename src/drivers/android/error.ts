// The error every part of the Android driver throws: a message and, when there is one, what to do about it.

export class AndroidError extends Error {
  readonly hint?: string;

  constructor(message: string, hint?: string) {
    super(hint ? `${message}\nhint: ${hint}` : message);
    this.hint = hint;
  }
}
