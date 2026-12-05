// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice THE product-name constants of the contracts: every domain-separation string that carries the product
///         name (EIP-712 domain names, CREATE2 salt tags) is spelled here and nowhere else.
/// @dev These strings fix one-time forwarder addresses and the meaning of user signatures, so they are permanent
///      after the first mainnet deployment. Wallets use the same strings off-chain.
library ProductNames {
    /// EIP-712 domain name of BridgeBase.forward signatures
    string internal constant BRIDGE_EIP712_NAME = "Sotto Bridge";
    /// CREATE2 salt tag of outgoing bridge forwarders
    string internal constant BRIDGE_OUT_TAG = "sotto.bridge.out.v1";
    /// CREATE2 salt tag of incoming bridge forwarders
    string internal constant BRIDGE_IN_TAG = "sotto.bridge.in.v1";
    /// EIP-712 domain name of TicketSwapAdapter, passed to its constructor at deployment
    string internal constant TICKET_EIP712_NAME = "sotto ticket";
}
