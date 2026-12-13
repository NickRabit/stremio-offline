import assert from "node:assert/strict";
import test from "node:test";
import { SHIPPED_TRAKT_CLIENT_ID, traktClientId } from "./client-id.js";

test("an administrator override wins and an empty setting falls back to the shipped id", () => {
  assert.equal(traktClientId({ traktClientId: "  admin-client-id  " }), "admin-client-id");
  assert.equal(traktClientId({ traktClientId: "   " }), SHIPPED_TRAKT_CLIENT_ID || undefined);
  assert.equal(traktClientId({}), SHIPPED_TRAKT_CLIENT_ID || undefined);
});
