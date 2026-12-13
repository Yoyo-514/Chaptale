import { Type } from 'typebox';
import { Compile } from 'typebox/compile';

/** 服务商取值表；接入一个才会出现在这里，未接入的不给假入口。 */
export const CloudProviderSchema = Type.Union([Type.Literal('dropbox'), Type.Literal('onedrive')]);

/** 文件 ID 由服务商返回，只校验长度，不限制字符集（如 Dropbox 的 `id:` 前缀）。 */
const REMOTE_ID = Type.String({ minLength: 1, maxLength: 2048 });

/** 无参数频道：状态查询与取消授权都只认空参数。 */
export const CloudNoArgsValidator = Compile(Type.Tuple([]));

export const CloudAuthArgsSchema = Type.Object(
  { provider: CloudProviderSchema, allowPlaintext: Type.Optional(Type.Literal(true)) },
  { additionalProperties: false }
);
export const CloudAuthArgsValidator = Compile(Type.Tuple([CloudAuthArgsSchema]));

export const CloudProviderArgsSchema = Type.Object({ provider: CloudProviderSchema }, { additionalProperties: false });
export const CloudProviderArgsValidator = Compile(Type.Tuple([CloudProviderArgsSchema]));

export const CloudBackupWorkArgsSchema = Type.Object(
  { workId: Type.String({ minLength: 1 }), target: Type.Union([CloudProviderSchema, Type.Literal('all')]) },
  { additionalProperties: false }
);
export const CloudBackupWorkArgsValidator = Compile(Type.Tuple([CloudBackupWorkArgsSchema]));

export const CloudBackupFileArgsSchema = Type.Object(
  { provider: CloudProviderSchema, fileId: REMOTE_ID },
  { additionalProperties: false }
);
export const CloudBackupFileArgsValidator = Compile(Type.Tuple([CloudBackupFileArgsSchema]));

export const CloudDiscardDownloadArgsValidator = Compile(Type.Tuple([Type.String({ minLength: 1 })]));
