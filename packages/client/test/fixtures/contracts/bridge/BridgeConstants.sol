// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ProductNames} from "../ProductNames.sol";

/// @notice Every domain-separation string of the bridge contracts, as the bridge code uses them. The name-bearing
///         ones are spelled in ProductNames.sol (the one product-name constants module of the contracts).
/// @dev These strings fix the one-time forwarder addresses (CREATE2 salts) and the
///      EIP-712 domain of the signatures users give to the keeper. Changing any of them after launch changes every
///      one-time address and invalidates every outstanding signature, so rename BEFORE the first mainnet deploy.
///      Wallets derive the same addresses and domain off-chain from the same strings.
library BridgeConstants {
    /// EIP-712 domain name of BridgeBase.forward signatures
    string internal constant EIP712_NAME = ProductNames.BRIDGE_EIP712_NAME;
    /// EIP-712 domain version
    string internal constant EIP712_VERSION = "1";
    /// CREATE2 salt tag of outgoing forwarders (money leaving this chain through Relay)
    string internal constant OUT_TAG = ProductNames.BRIDGE_OUT_TAG;
    /// CREATE2 salt tag of incoming forwarders (money arriving from Relay)
    string internal constant IN_TAG = ProductNames.BRIDGE_IN_TAG;
}
