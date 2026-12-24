/** Why Unlink GitHub must stay disabled, or null when a username and a
 *  password would still let the player sign in. Null flags mean the lookup
 *  could not read them: the card stays up and Unlink stays off, and
 *  `unlinkGithub` rechecks. The Support card shows this beside the button;
 *  `unlinkGithub` throws the same sentence when the flags are known. */
export function unlinkGithubBlockReason(hasUsername: boolean | null, hasPassword: boolean | null): string | null {
  if (hasUsername === null || hasPassword === null) {
    return "Couldn't check whether this player can sign in without GitHub.";
  }
  if (hasUsername && hasPassword) return null;
  const steps: string[] = [];
  if (!hasUsername) steps.push("set a username for them (Username, then Save)");
  if (!hasPassword) steps.push("give them a reset code so they can set a password");
  const [first, ...rest] = steps;
  return `This player cannot sign in without GitHub. First ${first}${rest.map((s) => `, then ${s}`).join("")}.`;
}
