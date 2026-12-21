import { useState } from 'react';
import { Box, Button, MenuItem, Select, TextField, Typography, FormControl, InputLabel, Link } from '@mui/material';
import { fromBech32 } from "@cosmjs/encoding";
import { explorerTxUrl, pollTxStatus } from './txStatus';

const assets = ['lunc', 'juris', 'eth', 'usdt', 'usdc', 'btc', 'paxg'];

const isValidAddress = (address: string, prefix: string): boolean => {
    try {
        // Explicit limit: cosmjs 0.38's default (Infinity) is rejected by @scure/base >= 2.x.
        const decoded = fromBech32(address, 90);
        if (!decoded) {
            return false;
        }
        return decoded.prefix === prefix;
    } catch {
        return false;
    }
}

const mintAsset = async (asset: string, address: string): Promise<{ txHash: string }> => {
    const assetLower = asset.toLowerCase();
    const response = await fetch(`/v1/mint/${assetLower}`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ receiver: address }),
    });

    if (!response.ok) {
        const obj = await response.json().catch(() => ({}));
        throw new Error('Faucet request failed: ' + (obj.error || `HTTP ${response.status}`));
    }

    return response.json();
}

export default function MintForm() {
    const [asset, setAsset] = useState<string>('');
    const [address, setAddress] = useState<string>('');
    const [result, setResult] = useState<string | null>(null);
    const [txHash, setTxHash] = useState<string | null>(null);
    const [loading, setLoading] = useState(false);

    const handleSubmit = async () => {
        if (!asset || !address) {
            setResult('❌ Error: Please fill in all fields.');
            return;
        }

        if (!isValidAddress(address, 'terra')) {
            setResult('❌ Error: Invalid Terra address.');
            return;
        }

        setTxHash(null);
        try {
            setLoading(true);
            const { txHash } = await mintAsset(asset, address);
            setTxHash(txHash);
            setResult('⏳ Submitted, waiting for the transaction to land…');
            const outcome = await pollTxStatus(txHash);
            if (outcome === 'included') setResult('✅ Confirmed: tokens are on their way to your wallet.');
            else if (outcome === 'failed') setResult('❌ The transaction did not go through. You can request again.');
            else setResult('⌛ Still pending. Check the explorer link for the latest state.');
        } catch (err: unknown) {
            setResult(`❌ Error: ${err instanceof Error ? err.message : String(err)}`);
            setTimeout(() => setResult(null), 6000);
        } finally {
            setLoading(false);
        }
    };

    return (
        <Box sx={{ maxWidth: 400, mx: 'auto', mt: 4, display: 'flex', flexDirection: 'column', gap: 2 }}>
            <Typography variant="h5" gutterBottom>
                Terra Classic Testnet Faucet
            </Typography>

            <FormControl fullWidth>
                <InputLabel id="asset-select-label">Asset</InputLabel>
                <Select
                    labelId="asset-select-label"
                    value={asset}
                    label="Asset"
                    onChange={(e) => setAsset(e.target.value)}
                >
                    {assets.map((a) => (
                        <MenuItem key={a} value={a}>{a.toUpperCase()}</MenuItem>
                    ))}
                </Select>
            </FormControl>

            <TextField
                label="Receiver Address"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                fullWidth
            />

            <Button variant="contained" onClick={handleSubmit} disabled={loading}>
                {loading ? 'Sending...' : 'Request'}
            </Button>

            {result && (
                <Typography variant="body2" sx={{ mt: 2 }}>
                    {result}
                </Typography>
            )}

            {txHash && (
                <Typography variant="body2" sx={{ wordBreak: 'break-all' }}>
                    Tx:{' '}
                    <Link href={explorerTxUrl(txHash)} target="_blank" rel="noopener noreferrer">
                        {txHash}
                    </Link>
                </Typography>
            )}
        </Box>
    );
}
