create function poppy_operations_guard() returns trigger language plpgsql as '
begin
  if tg_op = ''INSERT'' then
    if new.state <> ''awaiting_approval''
      or new.approver is not null or new.approved_at is not null or new.input_type is not null
      or new.reference is not null or new.idempotency_key is not null then
      raise exception ''poppy_operations: a new row starts awaiting approval and carries no approval'';
    end if;
    return new;
  end if;

  if new.user_id is distinct from old.user_id
    or new.added_company_id is distinct from old.added_company_id
    or new.account_id is distinct from old.account_id
    or new.session_id is distinct from old.session_id
    or new.supersedes_id is distinct from old.supersedes_id
    or new.operation_id is distinct from old.operation_id
    or new.revision is distinct from old.revision
    or new.expires_at is distinct from old.expires_at
    or new.terms_sealed is distinct from old.terms_sealed
    or new.summary_sealed is distinct from old.summary_sealed
    or new.request_method is distinct from old.request_method
    or new.request_url_sealed is distinct from old.request_url_sealed
    or new.request_headers_sealed is distinct from old.request_headers_sealed
    or new.request_body_sealed is distinct from old.request_body_sealed
    or new.request_digest is distinct from old.request_digest then
    raise exception ''poppy_operations: the revision and its stored request never change'';
  end if;

  if (new.approver, new.approved_at, new.input_type, new.reference, new.idempotency_key)
    is distinct from (old.approver, old.approved_at, old.input_type, old.reference, old.idempotency_key) then
    if not (old.state = ''awaiting_approval'' and new.state = ''approved''
      and old.approver is null and old.approved_at is null and old.input_type is null
      and old.reference is null and old.idempotency_key is null) then
      raise exception ''poppy_operations: the approval is set once, by the move to approved'';
    end if;
  end if;

  if new.state is distinct from old.state and (old.state, new.state) not in (
    (''awaiting_approval'', ''approved''),
    (''awaiting_approval'', ''declined''),
    (''awaiting_approval'', ''expired''),
    (''approved'', ''performed''),
    (''approved'', ''unknown''),
    (''approved'', ''declined''),
    (''approved'', ''expired''),
    (''unknown'', ''performed''),
    (''unknown'', ''declined''),
    (''unknown'', ''expired'')
  ) then
    raise exception ''poppy_operations: % to % is not an Operation state change'', old.state, new.state;
  end if;
  return new;
end
';
--> statement-breakpoint
create trigger poppy_operations_guard
  before insert or update on poppy_operations
  for each row execute function poppy_operations_guard();
