import Foundation
import Network

/// A small HTTP server. Records each request and closes without a response if `answer` returns nil.
final class TestServer: @unchecked Sendable {
  struct Request {
    var line: String
    var authorization: String?
    var body: String
  }

  typealias Answer = (status: Int, location: String?, body: String)

  private let listener: NWListener
  private let queue = DispatchQueue(label: "test-server")
  private let lock = NSLock()
  private var seen: [Request] = []
  private let answer: @Sendable (String) -> Answer?

  init(_ answer: @escaping @Sendable (String) -> Answer?) async throws {
    self.answer = answer
    let parameters = NWParameters.tcp
    parameters.requiredInterfaceType = .loopback
    listener = try NWListener(using: parameters)
    listener.newConnectionHandler = { [weak self] connection in
      guard let self else { return }
      connection.start(queue: self.queue)
      self.read(connection, Data())
    }
    try await withCheckedThrowingContinuation { (ready: CheckedContinuation<Void, Error>) in
      listener.stateUpdateHandler = { state in
        switch state {
        case .ready: ready.resume()
        case .failed(let e): ready.resume(throwing: e)
        default: break
        }
      }
      listener.start(queue: queue)
    }
    listener.stateUpdateHandler = nil
  }

  var base: String { "http://127.0.0.1:\(listener.port!.rawValue)" }
  var requests: [Request] { lock.withLock { seen } }
  func stop() { listener.cancel() }

  private func read(_ connection: NWConnection, _ had: Data) {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, done, error in
      let got = had + (data ?? Data())
      let text = String(decoding: got, as: UTF8.self)
      guard let end = text.range(of: "\r\n\r\n") else {
        if !done, error == nil { self.read(connection, got) }
        return
      }
      let head = text[..<end.lowerBound].components(separatedBy: "\r\n")
      let body = String(text[end.upperBound...])
      func header(_ name: String) -> String? {
        head.dropFirst().first { $0.lowercased().hasPrefix(name + ":") }?.dropFirst(name.count + 1).trimmingCharacters(in: .whitespaces)
      }
      if body.utf8.count < Int(header("content-length") ?? "0") ?? 0 {
        self.read(connection, got)
        return
      }
      let line = head[0].components(separatedBy: " ").prefix(2).joined(separator: " ")
      self.lock.withLock { self.seen.append(Request(line: line, authorization: header("authorization"), body: body)) }
      guard let a = self.answer(line) else { connection.cancel(); return }
      let location = a.location.map { "Location: \($0)\r\n" } ?? ""
      let reply = "HTTP/1.1 \(a.status) X\r\n\(location)Content-Length: \(a.body.utf8.count)\r\nConnection: close\r\n\r\n\(a.body)"
      connection.send(content: Data(reply.utf8), completion: .contentProcessed { _ in connection.cancel() })
    }
  }
}
