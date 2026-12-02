import assert from 'node:assert/strict'
import { translateReasoning } from './lib/translator.mjs'

const offline = process.argv.includes('--offline')
const apiKey = offline ? 'offline-only' : process.env.DEEPSEEK_API_KEY
if (!apiKey) throw new Error('请在当前终端设置 DEEPSEEK_API_KEY，不要把密钥写入文件。')
const sample = 'Open `src/main.js` and check the configuration.'
if (offline) globalThis.fetch = async (url, request) => {
  assert.equal(url, 'https://api.deepseek.com/v1/chat/completions')
  assert.equal(JSON.parse(request.body).messages.at(-1).content, 'Open ⟪P0⟫ and check the configuration.')
  return Response.json({ choices: [{ message: { content: '打开 ⟪P0⟫ 并检查配置。' } }] })
}
try {
  const { zhBody } = await translateReasoning({ text: sample, settings: { apiKey, timeoutMs: 20 } })
  assert.match(zhBody, /\p{Script=Han}/u)
  assert.ok(zhBody.includes('`src/main.js`'), '译文未保留代码路径')
  console.log(offline ? '离线模拟通过' : 'DeepSeek 实测通过', zhBody)
} catch (error) {
  console.error('翻译测试失败：', String(error.message).replaceAll(apiKey, '[已隐藏]'))
  process.exitCode = 1
}
