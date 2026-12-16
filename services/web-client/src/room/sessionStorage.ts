import type { Session } from "../api/protocol";

const STORAGE_KEY = "plotina.session";

export function saveSession(session: Session): void {
  sessionStorage.setItem(STORAGE_KEY, JSON.stringify(session));
}

export function loadSession(): Session | null {
  const rawValue = sessionStorage.getItem(STORAGE_KEY);

  if (!rawValue) {
    return null;
  }

  try {
    const value = JSON.parse(rawValue) as Partial<Session>;

    if (
      typeof value.token !== "string" ||
      typeof value.roomId !== "string" ||
      typeof value.displayName !== "string" ||
      typeof value.role !== "string"
    ) {
      clearSession();
      return null;
    }

    return {
      token: value.token,
      roomId: value.roomId,
      displayName: value.displayName,
      roomNameOwner: typeof value.roomNameOwner === "string" ? value.roomNameOwner : undefined,
      participantId:
        typeof value.participantId === "string" && value.participantId
          ? value.participantId
          : undefined,
      role: value.role,
      inviteCode:
        typeof value.inviteCode === "string" && value.inviteCode
          ? value.inviteCode
          : undefined,
      inviteLink:
        typeof value.inviteLink === "string" && value.inviteLink
          ? value.inviteLink
          : undefined
    };
  } catch {
    clearSession();
    return null;
  }
}

export function clearSession(): void {
  sessionStorage.removeItem(STORAGE_KEY);
}
