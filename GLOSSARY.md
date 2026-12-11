# Personal agent over Poppy

A personal assistant that acts for its users at businesses that speak the Personal Agent Protocol (Poppy). The protocol and the host app reuse several words, so every host term below carries a qualifier.

## Language

### Protocol

**Personal Agent**:
The deployed assistant as a Company sees it. One Personal Agent has one identity and acts for every User.
_Avoid_: Bot, client, agent (unqualified)

**Company**:
A business that the Personal Agent deals with over Poppy on behalf of a User.
_Avoid_: Merchant, provider, service, site

**User**:
An app user in the role of the person the Personal Agent acts for at a Company.
_Avoid_: Customer, principal, account

**Company User ID**:
The random identifier that stands for one User at one Company. It differs at every Company and reveals nothing about the person.
_Avoid_: User ID (unqualified), pairwise ID

**Session**:
A run of related activity for one User at one Company, such as a cart and an open conversation. A User can have several Sessions at the same Company.
_Avoid_: Visit, thread, session (lowercase or unqualified)

**Direct Sign-In**:
The User signs in to a Company on the Company's own page. The Personal Agent never sees the credentials.
_Avoid_: Connect, link account, OAuth login

**Operation**:
An action a Company carries out for a User, with exact terms that the User may have to approve first.
_Avoid_: Order, transaction, action (unqualified)

**Approval**:
The User's consent to the exact terms of one revision of an Operation. Only the User gives it, never the Eve agent.
_Avoid_: Confirmation, permission, consent (unqualified)

**Unknown outcome**:
The state of a request that was sent to a Company and got no answer. Nobody knows whether the Company acted on it.
_Avoid_: Failed, timed out, pending

**Company allowlist**:
The set of Companies that the Operator permits the Personal Agent to deal with.
_Avoid_: Whitelist, registry

**Added Company**:
A Company on the Company allowlist that a User has confirmed for their own use. A Company User ID exists only for an Added Company.
_Avoid_: Connected company, linked company, integration

**Sign out**:
End a User's account access at a Company and keep the Company User ID, so a later Direct Sign-In is the same identity.
_Avoid_: Disconnect, log out, unlink

**Forget**:
Sign out and remove everything held about a User at a Company. Adding the Company again starts a new identity.
_Avoid_: Delete, remove, disconnect

**Wire log**:
The Operator's redacted record of requests the Personal Agent sent to Companies. It holds no secrets and no message content.
_Avoid_: Audit log, protocol log, trace

**Poppy extension**:
An optional, separately versioned addition to the protocol that a Company and a Personal Agent both choose to support.
_Avoid_: Extension (unqualified), plugin

**Identity origin**:
The one web address where Companies find the Personal Agent's identity. It never changes.
_Avoid_: Base URL, public URL

**Mock Company**:
A Company that exists only for tests and rejects anything the protocol forbids.
_Avoid_: Fake, stub, sandbox

### Host app

**Operator**:
The person or team that runs a deployment and holds its keys.
_Avoid_: Admin, owner, developer

**App user**:
A person with an account in this app.
_Avoid_: User (unqualified), member

**Eve agent**:
The model-driven part of the Personal Agent that talks with app users and decides what to ask of a Company.
_Avoid_: Agent (unqualified), assistant

**Eve session**:
One durable conversation between an app user and the Eve agent.
_Avoid_: Session (unqualified), chat

**Login session**:
An app user's signed-in state in the web app.
_Avoid_: Session (unqualified)

**Eve extension**:
A bundle of Eve agent capabilities under one namespace.
_Avoid_: Extension (unqualified)
