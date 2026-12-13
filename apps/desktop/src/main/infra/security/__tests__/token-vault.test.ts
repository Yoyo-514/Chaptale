import { describe, expect, it } from 'vitest';

import { TokenVault, type SafeStorageLike, type SealedSecret } from '../token-vault';

/** 内存实现：与 Electron `safeStorage` 同形的可逆变换，只为验证封装行为而非加密强度。 */
function createStorage(available: boolean, failDecrypt = false): SafeStorageLike {
  return {
    isAsyncEncryptionAvailable: async () => available,
    encryptStringAsync: async value => Buffer.from(`enc:${value}`, 'utf8'),
    decryptStringAsync: async encrypted => {
      if (failDecrypt) throw new Error('密钥环已变更');

      return { result: encrypted.toString('utf8').replace(/^enc:/, '') };
    }
  };
}

describe('云同步凭据封装', () => {
  it('加密可用时标记为 encrypted 并原样取回', async () => {
    const vault = new TokenVault(createStorage(true));
    const sealed = await vault.seal('refresh-token-abc');

    expect(sealed.encryption).toBe('encrypted');
    expect(sealed.payload).not.toContain('refresh-token-abc');
    await expect(vault.open(sealed)).resolves.toBe('refresh-token-abc');
  });
  it('密钥环不可用时拒绝默认保存，明确同意只对本次有效', async () => {
    const vault = new TokenVault(createStorage(false));
    await expect(vault.seal('refresh-token-abc')).rejects.toThrow('未加密');
    const sealed = await vault.seal('refresh-token-abc', true);

    expect(sealed.encryption).toBe('plaintext');
    await expect(vault.open(sealed)).resolves.toBe('refresh-token-abc');
    await expect(vault.seal('second')).rejects.toThrow('未加密');
  });
  it('即使允许未加密保存，加密可用时仍优先加密，报错时不降级', async () => {
    const storage = createStorage(true);
    const vault = new TokenVault(storage);
    expect((await vault.seal('offline', true)).encryption).toBe('encrypted');
    storage.encryptStringAsync = async () => {
      throw new Error('加密失败');
    };
    await expect(vault.seal('offline', true)).rejects.toThrow('加密失败');
  });
  it('已加密的凭据在密钥环缺失或变更时拒绝静默返回空值', async () => {
    const sealed: SealedSecret = { encryption: 'encrypted', payload: Buffer.from('enc:x').toString('base64') };

    await expect(new TokenVault(createStorage(false)).open(sealed)).rejects.toThrow('密钥环不可用');
    await expect(new TokenVault(createStorage(true, true)).open(sealed)).rejects.toThrow('密钥环已变更');
  });
});
