import { NextRequest, NextResponse } from 'next/server';
import { Connection, Keypair, PublicKey, Transaction } from '@solana/web3.js';
import { 
  getAssociatedTokenAddress,
  createAssociatedTokenAccountInstruction,
  createTransferCheckedInstruction, 
  getMint,
  getAccount,
  TokenAccountNotFoundError
} from '@solana/spl-token';
import { SystemProgram } from '@solana/web3.js';
import { keypairIdentity, Metaplex } from '@metaplex-foundation/js';
import base58 from 'bs58';

// NFT Metadata - Update this with your NFT metadata URI or use a placeholder
const METADATA_URI = process.env.NEXT_PUBLIC_NFT_METADATA_URI || "https://arweave.net/placeholder-metadata-uri";

// Payment token address - Using mainnet USDC
const USDC_ADDRESS = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");

// Connection endpoint - Using Helius RPC
const ENDPOINT = process.env.HELIUS_URL || 'https://mainnet.helius-rpc.com/?api-key=218ab1d8-5f13-44e7-a2da-610c40d1b8cb';

// NFT details - can be customized per request
const NFT_NAME = "Marketplace NFT";
const NFT_SYMBOL = "MPNFT";

// The amount to charge in USDC (can be made configurable)
const PRICE_USDC = parseFloat(process.env.NEXT_PUBLIC_NFT_PRICE || "1");

// Temporary storage for mint keypairs (in production, use Redis or similar)
// Key: mint address, Value: keypair secret key (base58)
const mintKeypairCache = new Map<string, string>();

type InputData = {
  account: string;
  name?: string;
  symbol?: string;
  uri?: string;
}

type GetResponse = {
  label: string;
  icon: string;
}

export type PostResponse = {
  transaction: string; // Unsigned transaction (user signs first, then server adds shop + mint signatures)
  message: string;
  mintAddress?: string; // Mint address for the NFT (needed for signing step)
}

export type PostError = {
  error: string;
}

type SignRequest = {
  signedTransaction: string; // User-signed transaction (base64)
  mintAddress: string; // Mint address from the creation step
}

export async function GET() {
  const response: GetResponse = {
    label: "Solana Marketplace",
    icon: "https://solana.com/favicon.ico",
  };
  
  return NextResponse.json(response);
}

async function createNFTTransaction(account: PublicKey, nftName?: string, nftSymbol?: string, metadataUri?: string): Promise<PostResponse> {
  const connection = new Connection(ENDPOINT);

  console.log('=== Starting NFT Transaction Creation ===');
  console.log('Buyer account:', account.toString());
  console.log('RPC Endpoint:', ENDPOINT);
  console.log('NFT Price:', PRICE_USDC, 'USDC');
  console.log('NFT Name:', nftName || NFT_NAME);
  console.log('NFT Symbol:', nftSymbol || NFT_SYMBOL);
  console.log('NFT Metadata URI:', metadataUri || METADATA_URI);
  console.log('USDC Address:', USDC_ADDRESS.toString());

  // Get the shop keypair from the environment variable
  const shopPrivateKey = process.env.SHOP_PRIVATE_KEY;
  if (!shopPrivateKey) {
    console.error('SHOP_PRIVATE_KEY environment variable not found');
    throw new Error('SHOP_PRIVATE_KEY not found. Please check your .env.local file');
  }
  
  let shopKeypair: Keypair;
  try {
    shopKeypair = Keypair.fromSecretKey(base58.decode(shopPrivateKey));
    console.log('Shop wallet:', shopKeypair.publicKey.toString());
  } catch (error) {
    console.error('Failed to decode shop private key:', error);
    throw new Error('Invalid SHOP_PRIVATE_KEY format. Make sure it\'s a valid base58 encoded private key');
  }

  // Initialize Metaplex with shop keypair
  const metaplex = Metaplex
    .make(connection)
    .use(keypairIdentity(shopKeypair));

  const nfts = metaplex.nfts();

  // Create a new random mint keypair for this NFT
  const mintKeypair = Keypair.generate();
  const mintAddress = mintKeypair.publicKey.toString();
  console.log('NFT Mint address:', mintAddress);
  
  // Store the mint keypair temporarily (in production, use Redis with TTL)
  mintKeypairCache.set(mintAddress, base58.encode(mintKeypair.secretKey));

  // Get USDC mint info first
  const { decimals } = await getMint(connection, USDC_ADDRESS);

  // Get the associated token addresses
  const fromUsdcAddress = await getAssociatedTokenAddress(
    USDC_ADDRESS,
    account
  );

  const toUsdcAddress = await getAssociatedTokenAddress(
    USDC_ADDRESS,
    shopKeypair.publicKey
  );

  // Check if buyer's USDC account exists
  let buyerTokenAccount;
  try {
    buyerTokenAccount = await getAccount(connection, fromUsdcAddress);
    console.log('Buyer USDC account found:', fromUsdcAddress.toString());
    console.log('Buyer USDC balance:', Number(buyerTokenAccount.amount) / (10 ** decimals), 'USDC');
  } catch (error: any) {
    if (error instanceof TokenAccountNotFoundError) {
      console.error('Buyer has no USDC token account');
      throw new Error('No USDC token account found. Please ensure you have USDC in your wallet.');
    } else {
      throw error;
    }
  }

  // Check if buyer has enough USDC
  const requiredAmount = PRICE_USDC * (10 ** decimals);
  if (buyerTokenAccount && buyerTokenAccount.amount < requiredAmount) {
    console.error('Insufficient USDC balance:', {
      required: PRICE_USDC,
      available: Number(buyerTokenAccount.amount) / (10 ** decimals)
    });
    throw new Error(`Insufficient USDC balance. Required: ${PRICE_USDC} USDC, Available: ${Number(buyerTokenAccount.amount) / (10 ** decimals)} USDC`);
  }

  // Define rent amount needed for NFT creation
  const nftRentCost = 0.02; // NFT creation rent cost
  const transactionFeeBuffer = 0.005; // Transaction fees buffer
  const totalRequiredSOL = nftRentCost + transactionFeeBuffer;
  const totalRequiredLamports = Math.floor(totalRequiredSOL * 1e9);
  
  // Check if buyer has enough SOL for NFT creation rent + transaction fees
  const buyerBalance = await connection.getBalance(account);
  
  if (buyerBalance < totalRequiredLamports) {
    console.error('Insufficient SOL balance:', {
      required: totalRequiredSOL,
      available: buyerBalance / 1e9,
    });
    throw new Error(`Insufficient SOL balance. Required: ${totalRequiredSOL} SOL (${nftRentCost} for NFT rent + ${transactionFeeBuffer} for fees), Available: ${(buyerBalance / 1e9).toFixed(4)} SOL`);
  }
  
  console.log('Buyer SOL balance:', buyerBalance / 1e9, 'SOL');
  console.log('Total SOL required:', totalRequiredSOL, 'SOL');

  // Check if shop's USDC account exists
  let shopTokenAccount;
  try {
    shopTokenAccount = await getAccount(connection, toUsdcAddress);
    console.log('Shop USDC account found:', toUsdcAddress.toString());
  } catch (error: any) {
    if (error instanceof TokenAccountNotFoundError) {
      console.log('Shop USDC account not found, will create it');
      shopTokenAccount = null;
    } else {
      throw error;
    }
  }

  // Create single transaction with USDC transfer and NFT creation
  const latestBlockhash = await connection.getLatestBlockhash();
  const transaction = new Transaction();
  
  // If shop's token account doesn't exist, add instruction to create it FIRST
  if (!shopTokenAccount) {
    const createShopTokenAccountInstruction = createAssociatedTokenAccountInstruction(
      shopKeypair.publicKey, // payer
      toUsdcAddress, // associated token account
      shopKeypair.publicKey, // owner
      USDC_ADDRESS // mint
    );
    
    transaction.add(createShopTokenAccountInstruction);
  }

  // Create USDC transfer instruction
  const usdcTransferInstruction = createTransferCheckedInstruction(
    fromUsdcAddress, // from USDC address
    USDC_ADDRESS, // USDC mint address
    toUsdcAddress, // to USDC address
    account, // owner of the from USDC address (the buyer)
    PRICE_USDC * (10 ** decimals), // multiply by 10^decimals
    decimals
  );

  transaction.add(usdcTransferInstruction);
  
  // Transfer SOL from buyer to shop to cover NFT creation rent
  const nftRentTransferInstruction = SystemProgram.transfer({
    fromPubkey: account, // buyer pays the rent
    toPubkey: shopKeypair.publicKey, // shop receives SOL to pay for NFT creation
    lamports: Math.floor(nftRentCost * 1e9), // transfer the exact amount needed for rent
  });
  
  transaction.add(nftRentTransferInstruction);
  
  // Create NFT with provided metadata
  const transactionBuilder = await nfts.builders().create({
    uri: metadataUri || METADATA_URI,
    name: nftName || NFT_NAME,
    symbol: nftSymbol || NFT_SYMBOL,
    tokenOwner: account, // NFT is minted to the wallet submitting the transaction (buyer)
    updateAuthority: shopKeypair, // we retain update authority
    sellerFeeBasisPoints: 250, // 2.5% royalty
    useNewMint: mintKeypair, // we pass our mint in as the new mint to use
  });

  // Convert NFT builder to transaction
  const nftBuilderTransaction = await transactionBuilder.toTransaction(latestBlockhash);
  
  // Add NFT instructions to main transaction
  nftBuilderTransaction.instructions.forEach(instruction => {
    transaction.add(instruction);
  });
  
  // Set fee payer and blockhash for transaction
  transaction.feePayer = account;
  transaction.recentBlockhash = latestBlockhash.blockhash;
  transaction.lastValidBlockHeight = latestBlockhash.lastValidBlockHeight;

  console.log('Transaction created (unsigned) - user will sign first');
  console.log('Transaction Instructions:', transaction.instructions.length);

  // Serialize transaction (unsigned)
  const serialized = transaction.serialize({
    requireAllSignatures: false
  });

  const base64 = serialized.toString('base64');

  console.log('Transaction size:', serialized.length, 'bytes');
  console.log('Transaction unsigned - user will sign first, then server adds shop + mint signatures');

  const message = `Create your NFT for ${PRICE_USDC} USDC + ${totalRequiredSOL} SOL (NFT rent + fees) - Sign with your wallet first`;

  return {
    transaction: base64,
    message,
    mintAddress: mintKeypair.publicKey.toString(),
  };
}

async function addAdditionalSignatures(signedTransactionBase64: string, account: PublicKey, mintAddress: string): Promise<PostResponse> {
  const connection = new Connection(ENDPOINT);

  console.log('=== Adding Additional Signatures ===');
  console.log('Buyer account:', account.toString());
  console.log('Mint address:', mintAddress);

  // Get the shop keypair from the environment variable
  const shopPrivateKey = process.env.SHOP_PRIVATE_KEY;
  if (!shopPrivateKey) {
    console.error('SHOP_PRIVATE_KEY environment variable not found');
    throw new Error('SHOP_PRIVATE_KEY not found. Please check your .env.local file');
  }
  
  let shopKeypair: Keypair;
  try {
    shopKeypair = Keypair.fromSecretKey(base58.decode(shopPrivateKey));
    console.log('Shop wallet:', shopKeypair.publicKey.toString());
  } catch (error) {
    console.error('Failed to decode shop private key:', error);
    throw new Error('Invalid SHOP_PRIVATE_KEY format. Make sure it\'s a valid base58 encoded private key');
  }

  // Retrieve the mint keypair from cache
  const mintSecretKeyBase58 = mintKeypairCache.get(mintAddress);
  if (!mintSecretKeyBase58) {
    throw new Error('Mint keypair not found. The transaction may have expired. Please create a new NFT.');
  }
  
  let mintKeypair: Keypair;
  try {
    mintKeypair = Keypair.fromSecretKey(base58.decode(mintSecretKeyBase58));
    console.log('Retrieved mint keypair for:', mintKeypair.publicKey.toString());
  } catch (error) {
    console.error('Failed to decode mint secret key:', error);
    throw new Error('Invalid mint keypair format');
  }

  // Deserialize the user-signed transaction
  console.log('Deserializing user-signed transaction...');
  const userSignedTransaction = Transaction.from(Buffer.from(signedTransactionBase64, 'base64'));

  // Add shop and mint signatures
  console.log('Adding shop signature to transaction...');
  userSignedTransaction.partialSign(shopKeypair);
  
  console.log('Adding mint signature to transaction...');
  userSignedTransaction.partialSign(mintKeypair);

  // Serialize the fully signed transaction
  console.log('Serializing fully signed transaction...');
  const serialized = userSignedTransaction.serialize({
    requireAllSignatures: false
  });

  const base64 = serialized.toString('base64');

  console.log('Transaction size:', serialized.length, 'bytes');
  console.log('Transaction fully signed (user + shop + mint)');
  
  // Remove the mint keypair from cache after use (one-time use)
  mintKeypairCache.delete(mintAddress);

  const message = `Transaction fully signed - ready to send`;

  return {
    transaction: base64,
    message,
  };
}

export async function POST(request: NextRequest) {
  try {
    console.log('\n=== NFT Creation API Called ===');
    const body = await request.json();
    console.log('Request body keys:', Object.keys(body));
    
    // Check if this is a signing request (has signedTransaction) or a transaction creation request
    if ('signedTransaction' in body) {
      // This is a request to add additional signatures
      const { signedTransaction, account, mintAddress } = body as SignRequest & InputData;
      
      if (!signedTransaction) {
        console.error('No signedTransaction provided');
        return NextResponse.json(
          { error: "No signedTransaction provided" } as PostError, 
          { status: 400 }
        );
      }
      
      if (!account) {
        console.error('No account provided in signing request');
        return NextResponse.json(
          { error: "No account provided" } as PostError, 
          { status: 400 }
        );
      }
      
      if (!mintAddress) {
        console.error('No mintAddress provided in signing request');
        return NextResponse.json(
          { error: "No mintAddress provided" } as PostError, 
          { status: 400 }
        );
      }

      console.log('Adding additional signatures for account:', account);
      const signedOutputData = await addAdditionalSignatures(signedTransaction, new PublicKey(account), mintAddress);
      console.log('Additional signatures added successfully');
      
      return NextResponse.json(signedOutputData);
    } else {
      // This is a request to create a new transaction
      const { account, name, symbol, uri } = body as InputData;
      
      if (!account) {
        console.error('No account provided in request');
        return NextResponse.json(
          { error: "No account provided" } as PostError, 
          { status: 400 }
        );
      }

      console.log('Creating transaction for account:', account);
      const mintOutputData = await createNFTTransaction(
        new PublicKey(account),
        name,
        symbol,
        uri
      );
      console.log('Transaction created successfully');
      
      return NextResponse.json(mintOutputData);
    }
  } catch (error: any) {
    console.error('\n❌ Error in NFT creation API:', error);
    console.error('Error stack:', error.stack);
    
    // Return more specific error messages
    let errorMessage = 'Error processing request';
    if (error.message) {
      errorMessage = error.message;
    }
    
    return NextResponse.json(
      { error: errorMessage } as PostError, 
      { status: 500 }
    );
  }
}
