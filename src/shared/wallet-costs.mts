/** Blocks of possible price rise a fee is priced for. 1 is too tight on quiet networks. */
export const FEE_BLOCKS_MARGIN = 5;

/** The cost parameters of every wallet. A fee of 0 makes the SDK build an empty dust part, which the node refuses with 1010/117. */
export const WALLET_COST_PARAMETERS = Object.freeze({ additionalFeeOverhead: 1n, feeBlocksMargin: FEE_BLOCKS_MARGIN });
