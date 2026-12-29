/**
 * A guest is at most one of these. The database refuses more than one, and Notion
 * sometimes ticked two, such as a baby who was also a child: the first here wins.
 */
export const GUEST_KINDS = ['isStaff', 'isBaby', 'isChild', 'isPlusOne'] as const;
export type GuestKinds = Record<(typeof GUEST_KINDS)[number], boolean>;

export function oneKind(flags: Partial<GuestKinds>): GuestKinds {
  const kept = GUEST_KINDS.find((kind) => flags[kind]);
  return Object.fromEntries(GUEST_KINDS.map((kind) => [kind, kind === kept])) as GuestKinds;
}
