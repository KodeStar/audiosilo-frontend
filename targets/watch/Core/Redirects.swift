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
  private var bare = false
  private var allowedProbe = true
  private let probing: Bool

  private init(probing: Bool) { self.probing = probing }

  /// The answer to `r`; a redirect left there (one it may not follow, or one that names no place) is
  /// thrown as no answer.
  static func data(for r: URLRequest, on session: URLSession, probing: Bool = false) async throws -> Answer {
    let redirects = Redirects(probing: probing)
    let (data, response) = try await session.data(for: r, delegate: redirects)
    if let http = response as? HTTPURLResponse, (300..<400).contains(http.statusCode) {
      throw URLError(.redirectToNonExistentLocation)
    }
    guard redirects.lock.withLock({ redirects.allowedProbe }) else { throw URLError(.redirectToNonExistentLocation) }
    return Answer(data: data, response: response, bare: redirects.lock.withLock { redirects.bare })
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void)
  {
    let asked = task.originalRequest
    if probing, !AddressPicker.probeRedirect(from: response.url, to: request.url) {
      lock.withLock { allowedProbe = false }
    }
    guard AddressPicker.followsRedirect(method: asked?.httpMethod, asked: asked?.url?.absoluteString,
                                        nextMethod: request.httpMethod, next: request.url?.absoluteString)
    else {
      completionHandler(nil)
      return
    }
    var following = request
    if let token = asked?.value(forHTTPHeaderField: "Authorization") {
      // Back on its way to the very address it was for, from there (as OkHttp keeps it); nowhere else.
      let at = URLEndpoint(asked?.url)
      let stays = at != nil && at == URLEndpoint(response.url) && at == URLEndpoint(request.url)
      if stays, !lock.withLock({ bare }) {
        following.setValue(token, forHTTPHeaderField: "Authorization")
      } else {
        // Dropped already (above); said here too, so `bare` holds whatever the system does.
        following.setValue(nil, forHTTPHeaderField: "Authorization")
        lock.withLock { bare = true }
      }
    }
    completionHandler(following)
  }
}
