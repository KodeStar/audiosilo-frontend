// What the app's own requests do with a redirect (fe#568): `AddressPicker.followsRedirect`. The system
// follows any by itself, a 307 or 308 with the body, and drops `Authorization` on every one, so also on
// one that stays at its address (measured on watchOS 27.2). A background session's it follows without
// asking (`SyncUploader`).
import Foundation

final class Redirects: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
  struct Answer {
    var data: Data
    var response: URLResponse
    /// The token did not go with it: a 401 says nothing of it.
    var bare: Bool
  }

  private let lock = NSLock()
  private var refused = false
  private var bare = false

  /// The answer to `r`; a redirect it may not follow is thrown as no answer.
  static func data(for r: URLRequest, on session: URLSession) async throws -> Answer {
    let redirects = Redirects()
    let (data, response) = try await session.data(for: r, delegate: redirects)
    let (refused, bare) = redirects.lock.withLock { (redirects.refused, redirects.bare) }
    if refused { throw URLError(.redirectToNonExistentLocation) }
    return Answer(data: data, response: response, bare: bare)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void)
  {
    let asked = task.originalRequest
    let next = request.url?.absoluteString
    guard AddressPicker.followsRedirect(method: asked?.httpMethod, asked: asked?.url?.absoluteString,
                                        nextMethod: request.httpMethod, next: next)
    else {
      lock.withLock { refused = true }
      completionHandler(nil)
      return
    }
    var following = request
    if let token = asked?.value(forHTTPHeaderField: "Authorization") {
      // Back on its way to the very address it was for, from there (as OkHttp keeps it); nowhere else.
      let at = asked?.url.flatMap { URLEndpoint($0.absoluteString) }
      let stays = at != nil && at == response.url.flatMap { URLEndpoint($0.absoluteString) } && at == next.flatMap(URLEndpoint.init)
      if stays, !lock.withLock({ bare }) {
        following.setValue(token, forHTTPHeaderField: "Authorization")
      } else {
        lock.withLock { bare = true }
      }
    }
    completionHandler(following)
  }
}
