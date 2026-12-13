/** 云同步凭据仅在系统加密不可用且作者明确同意时才允许未加密保存。 */
export type SealedSecret = {
  encryption: 'encrypted' | 'plaintext';
  /** base64；`plaintext` 时是原文的 base64，只为让文件形状统一。 */
  payload: string;
};

/** Electron `safeStorage` 的结构子集；测试注入内存实现，避免为框架边界打桩。 */
export type SafeStorageLike = {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(plainText: string): Promise<Buffer>;
  decryptStringAsync(encrypted: Buffer): Promise<{ result: string }>;
};

export class TokenVault {
  constructor(private readonly storage: SafeStorageLike) {}

  encryptionAvailable(): Promise<boolean> {
    return this.storage.isAsyncEncryptionAvailable();
  }

  async seal(value: string, allowPlaintext = false): Promise<SealedSecret> {
    if (await this.encryptionAvailable()) {
      return { encryption: 'encrypted', payload: (await this.storage.encryptStringAsync(value)).toString('base64') };
    }

    if (!allowPlaintext) throw new Error('系统加密不可用，未获准以未加密方式保存凭据。请刷新账户后重试。');
    return { encryption: 'plaintext', payload: Buffer.from(value, 'utf8').toString('base64') };
  }

  /** 读不出来就抛错：静默返回空串会让上层把“无法解密”当成“没有凭据”继续往下跑。 */
  async open(sealed: SealedSecret): Promise<string> {
    const raw = Buffer.from(sealed.payload, 'base64');

    if (sealed.encryption === 'plaintext') {
      return raw.toString('utf8');
    }

    if (!(await this.storage.isAsyncEncryptionAvailable())) {
      throw new Error('系统密钥环不可用，无法读取已加密的云同步凭据');
    }

    return (await this.storage.decryptStringAsync(raw)).result;
  }
}
