// 共享错误类型

/** 凭据/前置条件缺失（loader 映射为 503，提示用户重新登录） */
export class ClientUnavailableError extends Error {
  constructor(message) {
    super(message)
    this.name = "ClientUnavailableError"
  }
}
