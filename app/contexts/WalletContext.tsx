"use client";

import React, { createContext, useContext, useEffect, useState, useCallback } from 'react';
import { useWallet, useConnection } from '@solana/wallet-adapter-react';
import { PublicKey } from '@solana/web3.js';

interface WalletContextType {
  publicKey: PublicKey | null;
  connected: boolean;
  connecting: boolean;
  disconnect: () => Promise<void>;
  signTransaction: any;
  connection: any;
  walletAddress: string | null;
  isWalletReady: boolean;
}

const WalletContext = createContext<WalletContextType | undefined>(undefined);

export function WalletProvider({ children }: { children: React.ReactNode }) {
  const wallet = useWallet();
  const { connection } = useConnection();
  const [walletAddress, setWalletAddress] = useState<string | null>(null);
  const [isWalletReady, setIsWalletReady] = useState(false);

  // Update wallet address when publicKey changes
  useEffect(() => {
    if (wallet.publicKey) {
      setWalletAddress(wallet.publicKey.toBase58());
      setIsWalletReady(true);
    } else {
      setWalletAddress(null);
      setIsWalletReady(false);
    }
  }, [wallet.publicKey]);

  // Log wallet state changes for debugging
  useEffect(() => {
    console.log('Wallet state changed:', {
      publicKey: wallet.publicKey?.toBase58(),
      connected: wallet.connected,
      connecting: wallet.connecting,
      walletAddress,
      isWalletReady
    });
  }, [wallet.publicKey, wallet.connected, wallet.connecting, walletAddress, isWalletReady]);

  const disconnect = useCallback(async () => {
    try {
      await wallet.disconnect();
      setWalletAddress(null);
      setIsWalletReady(false);
    } catch (error) {
      console.error('Error disconnecting wallet:', error);
    }
  }, [wallet]);

  const value: WalletContextType = {
    publicKey: wallet.publicKey,
    connected: wallet.connected,
    connecting: wallet.connecting,
    disconnect,
    signTransaction: wallet.signTransaction,
    connection,
    walletAddress,
    isWalletReady: isWalletReady && !!wallet.publicKey && !!wallet.signTransaction,
  };

  return (
    <WalletContext.Provider value={value}>
      {children}
    </WalletContext.Provider>
  );
}

export function useWalletContext() {
  const context = useContext(WalletContext);
  if (context === undefined) {
    // Return a default context during SSR or when provider is not available
    return {
      publicKey: null,
      connected: false,
      connecting: false,
      disconnect: async () => {},
      signTransaction: null,
      connection: null,
      walletAddress: null,
      isWalletReady: false,
    } as WalletContextType;
  }
  return context;
}
