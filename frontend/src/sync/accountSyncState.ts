let conflictedUserId: string | null = null
let readOnlyUserId: string | null = null

export function setAccountSyncConflict(userId: string, conflicted: boolean): void {
  if (conflicted) {
    conflictedUserId = userId
  } else if (conflictedUserId === userId) {
    conflictedUserId = null
  }
}

export function isAccountSyncConflicted(userId: string): boolean {
  return conflictedUserId === userId
}

export function setAccountSyncReadOnly(userId: string, readOnly: boolean): void {
  if (readOnly) {
    readOnlyUserId = userId
  } else if (readOnlyUserId === userId) {
    readOnlyUserId = null
  }
}

export function isAccountSyncReadOnly(userId: string): boolean {
  return readOnlyUserId === userId
}
