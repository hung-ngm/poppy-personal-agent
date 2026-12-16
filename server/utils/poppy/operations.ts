import { OPERATIONS_EXTENSION, serializeExtensionsHeader } from "./versions";

const OPERATIONS_MEMBER = serializeExtensionsHeader([OPERATIONS_EXTENSION]);

export function offersOperations(sessionValue: string): boolean {
  return sessionValue.split(",").some((member) => member.trim() === OPERATIONS_MEMBER);
}
