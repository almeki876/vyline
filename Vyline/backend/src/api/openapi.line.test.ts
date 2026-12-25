import { expect, test } from "bun:test";
import { lineOpenApiSpec } from "./openapi.line.js";

test("BFF OpenAPI documents implemented binary upload and restore routes", () => {
  const paths = lineOpenApiSpec.paths as Record<string, Record<string, any>>;
  expect(
    paths["/api/line/{accountId}/profile/image"]?.post.requestBody.content["image/*"],
  ).toBeDefined();
  expect(
    paths["/api/line/{accountId}/profile/background"]?.post.requestBody.content["image/*"],
  ).toBeDefined();
  expect(
    paths["/api/line/{accountId}/chats/{chatMid}/picture"]?.post.requestBody.content["image/*"],
  ).toBeDefined();
  expect(
    paths["/api/line/{accountId}/vyline/saved-media/{chatMid}/{messageId}/restore"]?.post,
  ).toBeDefined();

  // tqmane PR #96: 人工的な 11MB / base64 上限は無く、バッチは最大64件。
  const batch = (lineOpenApiSpec.components as any).schemas.MediaBatchRequest;
  expect(batch.properties.items.maxItems).toBe(64);
  expect(
    (lineOpenApiSpec.components as any).schemas.MediaBatchItem.properties.dataBase64.maxLength,
  ).toBeUndefined();
  // ストリーミング・ステージング経路が文書化されている。
  expect(paths["/api/line/{accountId}/send-media-batch/start"]?.post).toBeDefined();
  expect(
    paths["/api/line/{accountId}/send-media-batch/{uploadId}/items/{index}"]?.put,
  ).toBeDefined();
  expect(paths["/api/line/{accountId}/send-media-batch/{uploadId}/complete"]?.post).toBeDefined();
});
