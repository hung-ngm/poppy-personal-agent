# No automatic resend unless the protocol makes the resend safe

A request to a Company can time out after the Company has already acted on it, and a second copy could buy or book the same thing twice. The engine resends a request only where the protocol itself makes the resend safe. Every other request that gets no answer ends in an unknown outcome, which the engine records and reports to the User.

The protocol makes three kinds of resend safe.

- A read.
- A conversation `POST` with the same request id. The Company returns its original response and does not act again (spec 1.0:1522 and 1603-1611).
- A request with the same Approval and the same stored bytes, before the approved revision expires. The Company performs each Operation at most once, however many times its Approval arrives (Operations extension, section 7).

After `approval_required`, the engine sends the exact stored request bytes with the Approval header, because the Company compares the request against the approved terms.

## Consequences

An API `POST`, `PUT`, `PATCH`, or `DELETE` that carries no Approval is never resent after a timeout. While an Operation's outcome is unknown, the engine approves no new Operation for the same action and does not ask the User to.
