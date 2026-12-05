# Golden vectors for packages/client/test/fixtures-hl-trading.json, produced with the official hyperliquid-python-sdk.
import json, sys, copy
import eth_account
from eth_utils import to_hex
from importlib.metadata import version
from hyperliquid.utils import signing as S
from hyperliquid.utils.types import Cloid

w = eth_account.Account.from_key("0x0123456789012345678901234567890123456789012345678901234567890123")
BUILDER = {"b": "0x1234567890abcdef1234567890abcdef12345678", "f": 25}
NONCE = 1764500000000
out = {"generator": f"hyperliquid-python-sdk {version('hyperliquid-python-sdk')}, eth-account {version('eth-account')}, msgpack {version('msgpack')}",
       "address": w.address, "l1": [], "user": [], "wire": {}}

def l1(name, action, vault=None, expires=None):
    for mainnet in (True, False):
        sig = S.sign_l1_action(w, action, vault, NONCE, expires, mainnet)
        out["l1"].append({"name": name, "action": action, "nonce": NONCE, "vault": vault, "expiresAfter": expires,
                          "mainnet": mainnet, "hash": to_hex(S.action_hash(action, vault, NONCE, expires)), "sig": sig})

def req(coin_asset, is_buy, sz, px, ot, ro=False, cloid=None):
    r = {"coin": "X", "is_buy": is_buy, "sz": sz, "limit_px": px, "order_type": ot, "reduce_only": ro}
    if cloid: r["cloid"] = Cloid.from_str(cloid)
    return S.order_request_to_order_wire(r, coin_asset)

# perps market-style IOC with builder
l1("order-ioc-builder", S.order_wires_to_order_action([req(0, True, 0.00123, 91234.0, {"limit": {"tif": "Ioc"}})], copy.deepcopy(BUILDER)))
# HIP-3 asset (xyz dex index 1 -> 110000 + i), ALO, cloid
l1("order-hip3-alo-cloid", S.order_wires_to_order_action([req(110001, False, 1.5, 431.27, {"limit": {"tif": "Alo"}}, cloid="0x000000000000000000000000000000ff")], copy.deepcopy(BUILDER)))
# spot (10000 + index) GTC
l1("order-spot-gtc", S.order_wires_to_order_action([req(10107, True, 12.34, 0.0012345, {"limit": {"tif": "Gtc"}})], copy.deepcopy(BUILDER)))
# entry + TP + SL (normalTpsl)
l1("order-entry-tp-sl", S.order_wires_to_order_action([
    req(1, True, 0.05, 3200.5, {"limit": {"tif": "Gtc"}}),
    req(1, False, 0.05, 3456.7, {"trigger": {"triggerPx": 3500, "isMarket": True, "tpsl": "tp"}}, ro=True),
    req(1, False, 0.05, 2700.1, {"trigger": {"triggerPx": 2900, "isMarket": True, "tpsl": "sl"}}, ro=True),
], copy.deepcopy(BUILDER), "normalTpsl"))
# position TP/SL (positionTpsl), limit trigger
l1("order-position-tpsl", S.order_wires_to_order_action([
    req(5, False, 10, 1.2345, {"trigger": {"triggerPx": 1.25, "isMarket": False, "tpsl": "tp"}}, ro=True),
], copy.deepcopy(BUILDER), "positionTpsl"))
# reduce-only market close, big oid range values
l1("order-reduce-only", S.order_wires_to_order_action([req(159, False, 1000, 0.000123, {"limit": {"tif": "Ioc"}}, ro=True)], copy.deepcopy(BUILDER)))
# batchModify (what the client library's modify uses)
l1("batchModify", {"type": "batchModify", "modifies": [{"oid": 45678901234, "order": req(0, True, 0.002, 90000.0, {"limit": {"tif": "Gtc"}})},
                                                     {"oid": "0x000000000000000000000000000000ab", "order": req(110001, False, 2, 440.5, {"limit": {"tif": "Alo"}}, cloid="0x000000000000000000000000000000ab")}]})
l1("cancel", {"type": "cancel", "cancels": [{"a": 0, "o": 45678901234}, {"a": 110001, "o": 1}]})
l1("cancelByCloid", {"type": "cancelByCloid", "cancels": [{"asset": 10107, "cloid": "0x000000000000000000000000000000ff"}]})
l1("updateLeverage-isolated", {"type": "updateLeverage", "asset": 110001, "isCross": False, "leverage": 10})
l1("updateIsolatedMargin", {"type": "updateIsolatedMargin", "asset": 3, "isBuy": True, "ntli": S.float_to_usd_int(-12.5)})
l1("scheduleCancel", {"type": "scheduleCancel", "time": NONCE + 60000})
l1("order-expires", S.order_wires_to_order_action([req(0, True, 0.001, 90000, {"limit": {"tif": "Gtc"}})], copy.deepcopy(BUILDER)), expires=NONCE + 30000)

def user(name, fn, action):
    for mainnet in (True, False):
        a = copy.deepcopy(action)
        sig = fn(w, a, mainnet)
        out["user"].append({"name": name, "action": a, "mainnet": mainnet, "sig": sig})

user("approveBuilderFee", S.sign_approve_builder_fee, {"maxFeeRate": "0.025%", "builder": BUILDER["b"], "nonce": NONCE, "type": "approveBuilderFee"})
user("userSetAbstraction", S.sign_user_set_abstraction_action, {"type": "userSetAbstraction", "user": w.address.lower(), "abstraction": "disabled", "nonce": NONCE})
user("sendAsset", S.sign_send_asset_action, {"type": "sendAsset", "destination": w.address.lower(), "sourceDex": "", "destinationDex": "xyz", "token": "USDC:0x6d1e7cde53ba9467b783cb7c530ce054", "amount": "25.5", "fromSubAccount": "", "nonce": NONCE})
user("usdClassTransfer", S.sign_usd_class_transfer_action, {"type": "usdClassTransfer", "amount": "100.25", "toPerp": True, "nonce": NONCE})
user("usdSend", S.sign_usd_transfer_action, {"destination": "0x5e9ee1089755c3435139848e47e6635505d5a13a", "amount": "13.37", "time": NONCE, "type": "usdSend"})
user("spotSend", S.sign_spot_transfer_action, {"destination": "0x5e9ee1089755c3435139848e47e6635505d5a13a", "amount": "1.5", "token": "USDC:0x6d1e7cde53ba9467b783cb7c530ce054", "time": NONCE, "type": "spotSend"})
user("withdraw3", S.sign_withdraw_from_bridge_action, {"destination": "0x5e9ee1089755c3435139848e47e6635505d5a13a", "amount": "20", "time": NONCE, "type": "withdraw3"})

for x in [0.00001231, 1.033, 91234.0, 100, 0.1 + 0.2, 1e-8, 123456789.12345678, -0.0, 3200.5, 0.0012345]:
    out["wire"][repr(x)] = S.float_to_wire(x)

json.dump(out, sys.stdout, indent=1)
