// Policy for the local browser demo faucet.
//
// The unsigned test faucet creates units from nothing. It is disabled by default, even in
// local browser mode, and can be enabled only for development by adding ?demoFaucet=1 to
// the page address. A connected node never enables it: on a node, units exist only through
// Genesis or transfers.
export const DEMO_FAUCET_QUERY_PARAM = "demoFaucet";

export function demoFaucetEnabled({ nodeConnected = false, search = "" } = {}) {
  if (nodeConnected) return false;
  if (typeof search !== "string" || search.length === 0 || search.length > 2048) return false;
  const query = search.startsWith("?") ? search.slice(1) : search;
  const values = new URLSearchParams(query).getAll(DEMO_FAUCET_QUERY_PARAM);
  return values.length === 1 && values[0] === "1";
}
