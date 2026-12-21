import { getLogger, getSigner } from "./env";

export type AddressAmountRecord = Record<string, { address: string; amount: number }>;

const addressAmounts: AddressAmountRecord = {
    'usdt': { address: 'terra12yh4swzkm2acjsk57u77ems8v6q5nrc0aeekn37jxgpxdfrstnnsd7lqqq', amount: 1000000000 },
    'paxg': { address: 'terra10jv9jll42c765xwt5aw65htp3lc433qy2nefvkh4ushlente6fqqk6xsul', amount: 300000 },
    'btc': { address: 'terra12x7n2cpnpctghhhvn9xh7tl6yh0u9jyvr4kjhphw69jpp85x24nsphmqt0', amount: 100000 },
    'usdc': { address: 'terra154hadnff5fu6lj2nlf0zpqlfmaquy0qelhvd8qrpgtlsyvvtywkqsd05p3', amount: 1000000000 },
    'eth': { address: 'terra1jha0esm2dygyyvmupdxqt2vy59mq6kh5f2c3a8z8d6tjyq3ahtvqet3m82', amount: 300000 },
}

export async function handlerCwMint(
    name: string,
    receiver: string,
): Promise<string> {
    if (!name || !receiver) {
        throw new Error("Missing 'name' or 'receiver' field.");
    }

    if (typeof receiver !== 'string' || !receiver.startsWith('terra1')) {
        throw new Error("Missing or invalid 'receiver' field.");
    }

    if (!addressAmounts || typeof addressAmounts !== 'object') {
        throw new Error("Invalid 'addressAmounts' field.");
    }

    if (!addressAmounts[name]) {
        throw new Error(`No address found for requested name '${name}'`);
    }

    var client;
    try {
        client = await getSigner();
    } catch (error) {
        throw new Error(`Failed to connect to the blockchain: ${error}`);
    }

    const msg = {
        mint: {
            recipient: receiver,
            amount: addressAmounts[name].amount.toString() || '0',
        }
    }

    let sender;
    try {
        sender = (await client.wallet.getAccounts())[0].address;
    } catch (error) {
        throw new Error(`Failed to get sender address: ${error}`);
    }
    
    try {
        let res =  await client.client.execute(
            sender,
            addressAmounts[name].address,
            msg,
            "auto",
        );
        if (!res) {
            throw new Error(`Transaction failed with - got no transaction hash.`);
        }
        if (!res.transactionHash) {
            throw new Error(`Transaction failed with - got no transaction hash.`);
        }
        getLogger('cw_send').info(`Transaction successful: ${res.transactionHash}`);
        return res.transactionHash;
    } catch (error) {
        getLogger('cw_send').error(`Failed to execute transaction: ${error}`);
        throw new Error(`Failed to execute transaction: ${error}`);
    }

}