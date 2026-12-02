/** The unit a flood is measured in: one IPv4 address, or one IPv6 /48, the block a single
 *  site is commonly handed and can rotate through freely. */
export function sourceGroup(address: string): string {
  if (!address.includes(":")) return address;
  const [head = "", tail = ""] = address.split("::");
  const left = head ? head.split(":") : [];
  const right = address.includes("::") && tail ? tail.split(":") : [];
  const words = [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${words.slice(0, 3).map((word) => Number.parseInt(word, 16).toString(16)).join(":")}::/48`;
}
