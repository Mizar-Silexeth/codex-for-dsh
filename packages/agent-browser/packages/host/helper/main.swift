import Foundation
import Darwin

private let protocolVersion = 1
private let maxHandshakeBytes = 4096
private let maxPumpBufferBytes = 32 * 1024 * 1024
private let ioChunkBytes = 64 * 1024

private var terminationRequested: sig_atomic_t = 0

private func terminationHandler(_ signal: Int32) {
  terminationRequested = 1
}

private func nowMs() -> Int64 {
  Int64(Date().timeIntervalSince1970 * 1000)
}

private func systemError(_ operation: String) -> String {
  "\(operation): \(String(cString: strerror(errno)))"
}

private func logLine(_ path: String, _ message: String) {
  let line = "\(nowMs()) \(message)\n"
  guard let data = line.data(using: .utf8) else { return }
  let fd = open(path, O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW, 0o600)
  guard fd >= 0 else { return }
  defer { close(fd) }
  data.withUnsafeBytes { bytes in
    _ = write(fd, bytes.baseAddress, data.count)
  }
}

private func secureStat(_ path: String, expectedMode: mode_t? = nil) -> stat {
  var info = stat()
  guard lstat(path, &info) == 0 else {
    fputs("helper: \(systemError("lstat \(path)"))\n", stderr)
    exit(64)
  }
  guard info.st_uid == getuid() else {
    fputs("helper: owner mismatch for \(path)\n", stderr)
    exit(64)
  }
  if let expectedMode, (info.st_mode & 0o777) != expectedMode {
    fputs("helper: mode mismatch for \(path)\n", stderr)
    exit(64)
  }
  return info
}

private func validateDirectory(_ path: String, expectedMode: mode_t? = nil) {
  let info = secureStat(path, expectedMode: expectedMode)
  guard info.st_mode & S_IFMT == S_IFDIR else {
    fputs("helper: not a directory: \(path)\n", stderr)
    exit(64)
  }
}

private func validateExecutable(_ path: String) {
  let info = secureStat(path)
  guard info.st_mode & S_IFMT == S_IFREG, (info.st_mode & 0o111) != 0 else {
    fputs("helper: not an executable regular file: \(path)\n", stderr)
    exit(64)
  }
}

private func validateLauncherExecutable(_ path: String) {
  var info = stat()
  guard lstat(path, &info) == 0 else {
    fputs("helper: \(systemError("lstat \(path)"))\n", stderr)
    exit(64)
  }
  guard info.st_mode & S_IFMT == S_IFREG, (info.st_mode & 0o111) != 0 else {
    fputs("helper: launcher is not an executable regular file: \(path)\n", stderr)
    exit(64)
  }
  if info.st_uid == 0 && (info.st_mode & S_ISGID) == 0 {
    fputs("helper: root-owned launcher must be setgid: \(path)\n", stderr)
    exit(64)
  }
}

private struct LaunchConfig: Codable {
  let protocolVersion: Int
  let configPath: String
  let helperExecutablePath: String
  let launchId: String
  let token: String
  let hostPid: Int32
  let runtimeDir: String
  let socketPath: String
  let readyPath: String
  let spawnPath: String
  let logPath: String
  let chromiumPath: String
  let chromiumLauncherPath: String?
  let chromiumArgs: [String]
  let profileDir: String
  let handshakeTimeoutMs: Int
  let acceptTimeoutMs: Int
}

private struct ReadyRecord: Codable {
  let protocolVersion: Int
  let launchId: String
  let token: String
  let hostPid: Int32
  let helperPid: Int32
  let chromiumPid: Int32
  let processGroupId: Int32
  let chromiumPath: String
  let socketPath: String
  let readyAtMs: Int64
}

private struct SpawnRecord: Codable {
  let protocolVersion: Int
  let launchId: String
  let token: String
  let hostPid: Int32
  let helperPid: Int32
  let chromiumPid: Int32
  let processGroupId: Int32
  let chromiumPath: String
  let spawnedAtMs: Int64
}

private struct Handshake: Codable {
  let protocolVersion: Int
  let launchId: String
  let token: String
  let hostPid: Int32
}

private func writeJSONAtomically<T: Encodable>(_ path: String, _ value: T) -> Bool {
  let encoder = JSONEncoder()
  encoder.outputFormatting = [.sortedKeys]
  let data: Data
  do {
    data = try encoder.encode(value)
  } catch {
    fputs("helper: JSON encoding failed: \(error)\n", stderr)
    return false
  }
  let temporary = "\(path).tmp.\(getpid())"
  let fd = open(temporary, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
  guard fd >= 0 else {
    fputs("helper: \(systemError("open \(temporary)"))\n", stderr)
    return false
  }
  var written = 0
  var writeFailed = false
  data.withUnsafeBytes { bytes in
    var offset = 0
    while offset < data.count {
      let count = write(fd, bytes.baseAddress?.advanced(by: offset), data.count - offset)
      if count < 0 {
        if errno == EINTR { continue }
        writeFailed = true
        break
      }
      if count == 0 {
        writeFailed = true
        break
      }
      offset += count
    }
    written = offset
  }
  if writeFailed || written != data.count {
    close(fd)
    unlink(temporary)
    fputs("helper: \(systemError("write \(temporary)"))\n", stderr)
    return false
  }
  guard fsync(fd) == 0 else {
    close(fd)
    unlink(temporary)
    fputs("helper: \(systemError("fsync \(temporary)"))\n", stderr)
    return false
  }
  guard close(fd) == 0 else {
    unlink(temporary)
    fputs("helper: \(systemError("close \(temporary)"))\n", stderr)
    return false
  }
  guard rename(temporary, path) == 0 else {
    unlink(temporary)
    fputs("helper: \(systemError("rename \(path)"))\n", stderr)
    return false
  }
  return true
}

private func constantTimeEqual(_ left: String, _ right: String) -> Bool {
  let a = Array(left.utf8)
  let b = Array(right.utf8)
  guard a.count == b.count else { return false }
  var difference: UInt8 = 0
  for index in a.indices {
    difference |= a[index] ^ b[index]
  }
  return difference == 0
}

private func validateConfig(_ config: LaunchConfig) {
  guard config.protocolVersion == protocolVersion else {
    fputs("helper: unsupported protocol version\n", stderr)
    exit(64)
  }
  guard config.launchId.count >= 16, config.token.count >= 32, config.hostPid > 1 else {
    fputs("helper: invalid launch identity\n", stderr)
    exit(64)
  }
  guard (50...120_000).contains(config.handshakeTimeoutMs), (50...120_000).contains(config.acceptTimeoutMs) else {
    fputs("helper: invalid timeout\n", stderr)
    exit(64)
  }
  let runtimeDir = config.runtimeDir
  let expectedPaths = [config.socketPath, config.readyPath, config.spawnPath, config.logPath]
  for path in expectedPaths {
    guard ((path as NSString).deletingLastPathComponent) == runtimeDir else {
      fputs("helper: runtime path escaped launch directory\n", stderr)
      exit(64)
    }
  }
  validateDirectory(runtimeDir, expectedMode: 0o700)
  validateDirectory(config.profileDir)
  validateExecutable(config.chromiumPath)
  if let launcherPath = config.chromiumLauncherPath {
    validateLauncherExecutable(launcherPath)
  }
  guard config.chromiumArgs.contains("--headless=new") else {
    fputs("helper: missing --headless=new\n", stderr)
    exit(64)
  }
  guard config.chromiumArgs.contains("--remote-debugging-pipe") else {
    fputs("helper: missing --remote-debugging-pipe\n", stderr)
    exit(64)
  }
  for argument in config.chromiumArgs {
    if argument == "--no-sandbox" || argument.hasPrefix("--no-sandbox=") {
      fputs("helper: forbidden --no-sandbox\n", stderr)
      exit(64)
    }
    if argument == "--disable-setuid-sandbox" || argument.hasPrefix("--disable-setuid-sandbox=") {
      fputs("helper: forbidden --disable-setuid-sandbox\n", stderr)
      exit(64)
    }
    if argument == "--remote-debugging-port" || argument.hasPrefix("--remote-debugging-port=") {
      fputs("helper: forbidden --remote-debugging-port\n", stderr)
      exit(64)
    }
  }
  guard config.socketPath.utf8.count < MemoryLayout<sockaddr_un>.size else {
    fputs("helper: socket path is too long\n", stderr)
    exit(64)
  }
}

private func setNonBlocking(_ fd: Int32) -> Bool {
  let flags = fcntl(fd, F_GETFL)
  guard flags >= 0, fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0 else {
    fputs("helper: \(systemError("fcntl nonblocking"))\n", stderr)
    return false
  }
  return true
}

private func writeAll(_ fd: Int32, _ data: Data, timeoutMs: Int) -> Bool {
  let deadline = Date().addingTimeInterval(Double(timeoutMs) / 1000)
  return data.withUnsafeBytes { bytes -> Bool in
    var offset = 0
    while offset < data.count {
      let remaining = max(0, Int(deadline.timeIntervalSinceNow * 1000))
      var descriptor = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
      let ready = poll(&descriptor, 1, Int32(min(remaining, 100)))
      if ready < 0 {
        if errno == EINTR { continue }
        return false
      }
      if ready == 0 {
        if Date() >= deadline { return false }
        continue
      }
      if descriptor.revents & Int16(POLLERR | POLLHUP | POLLNVAL) != 0 { return false }
      let count = write(fd, bytes.baseAddress?.advanced(by: offset), data.count - offset)
      if count < 0 {
        if errno == EINTR || errno == EAGAIN { continue }
        return false
      }
      if count == 0 { return false }
      offset += count
    }
    return true
  }
}

private func readLine(_ fd: Int32, maxBytes: Int, timeoutMs: Int) -> String? {
  let deadline = Date().addingTimeInterval(Double(timeoutMs) / 1000)
  var data = Data()
  var byte: UInt8 = 0
  while data.count < maxBytes {
    let remaining = max(0, Int(deadline.timeIntervalSinceNow * 1000))
    var descriptor = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
    let ready = poll(&descriptor, 1, Int32(min(remaining, 100)))
    if ready < 0 {
      if errno == EINTR { continue }
      return nil
    }
    if ready == 0 {
      if Date() >= deadline { return nil }
      continue
    }
    if descriptor.revents & Int16(POLLERR | POLLHUP | POLLNVAL) != 0 { return nil }
    let count = read(fd, &byte, 1)
    if count == 0 { return nil }
    if count < 0 {
      if errno == EINTR || errno == EAGAIN { continue }
      return nil
    }
    if byte == 0x0a { return String(data: data, encoding: .utf8) }
    data.append(byte)
  }
  return nil
}

private func duplicateToHighDescriptor(_ fd: Int32) -> Int32 {
  let duplicate = fcntl(fd, F_DUPFD_CLOEXEC, 10)
  if duplicate < 0 {
    fputs("helper: \(systemError("fcntl dup"))\n", stderr)
    exit(72)
  }
  return duplicate
}

private func spawnChromium(_ config: LaunchConfig) -> (child: Int32, input: Int32, output: Int32) {
  var childInputPipe: [Int32] = [-1, -1]
  var childOutputPipe: [Int32] = [-1, -1]
  guard pipe(&childInputPipe) == 0 else {
    fputs("helper: \(systemError("pipe input"))\n", stderr)
    exit(72)
  }
  guard pipe(&childOutputPipe) == 0 else {
    close(childInputPipe[0])
    close(childInputPipe[1])
    fputs("helper: \(systemError("pipe output"))\n", stderr)
    exit(72)
  }

  let childInput = duplicateToHighDescriptor(childInputPipe[0])
  let childOutput = duplicateToHighDescriptor(childOutputPipe[1])
  close(childInputPipe[0])
  close(childOutputPipe[1])

  var fileActions: posix_spawn_file_actions_t?
  guard posix_spawn_file_actions_init(&fileActions) == 0 else {
    fputs("helper: \(systemError("posix_spawn_file_actions_init"))\n", stderr)
    exit(72)
  }
  defer { posix_spawn_file_actions_destroy(&fileActions) }
  guard posix_spawn_file_actions_adddup2(&fileActions, childInput, 3) == 0,
        posix_spawn_file_actions_adddup2(&fileActions, childOutput, 4) == 0,
        posix_spawn_file_actions_addclose(&fileActions, childInput) == 0,
        posix_spawn_file_actions_addclose(&fileActions, childOutput) == 0 else {
    fputs("helper: \(systemError("posix_spawn file actions"))\n", stderr)
    exit(72)
  }

  var attributes: posix_spawnattr_t?
  guard posix_spawnattr_init(&attributes) == 0 else {
    fputs("helper: \(systemError("posix_spawnattr_init"))\n", stderr)
    exit(72)
  }
  defer { posix_spawnattr_destroy(&attributes) }
  let flags = Int16(POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_CLOEXEC_DEFAULT)
  guard posix_spawnattr_setflags(&attributes, flags) == 0,
        posix_spawnattr_setpgroup(&attributes, 0) == 0 else {
    fputs("helper: \(systemError("posix_spawnattr configure"))\n", stderr)
    exit(72)
  }

  let wrapperArgs = [
    config.helperExecutablePath,
    "--chromium-wrapper",
    "--config",
    config.configPath,
    "--helper-pid",
    String(getpid()),
  ]
  var argv = wrapperArgs.map { strdup($0) }
  argv.append(nil)
  defer {
    for pointer in argv {
      if let pointer { free(pointer) }
    }
  }

  var childPid: Int32 = 0
  let spawnResult = config.helperExecutablePath.withCString { executable in
    argv.withUnsafeMutableBufferPointer { arguments in
      posix_spawn(&childPid, executable, &fileActions, &attributes, arguments.baseAddress, environ)
    }
  }
  guard spawnResult == 0 else {
    close(childInput)
    close(childOutput)
    errno = spawnResult
    fputs("helper: \(systemError("posix_spawn Chromium"))\n", stderr)
    exit(72)
  }

  close(childInput)
  close(childOutput)
  let parentInput = childInputPipe[1]
  let parentOutput = childOutputPipe[0]
  return (childPid, parentInput, parentOutput)
}

private func createListeningSocket(_ path: String) -> Int32 {
  if lstat(path, nil) == 0 {
    fputs("helper: socket path already exists\n", stderr)
    return -1
  }
  let fd = socket(AF_UNIX, SOCK_STREAM, 0)
  guard fd >= 0 else {
    fputs("helper: \(systemError("socket"))\n", stderr)
    return -1
  }
  var address = sockaddr_un()
  address.sun_family = sa_family_t(AF_UNIX)
  let pathBytes = Array(path.utf8) + [0]
  guard pathBytes.count <= MemoryLayout.size(ofValue: address.sun_path) else {
    close(fd)
    fputs("helper: socket path is too long\n", stderr)
    return -1
  }
  withUnsafeMutableBytes(of: &address.sun_path) { destination in
    pathBytes.withUnsafeBytes { source in
      destination.copyBytes(from: source)
    }
  }
  let bindResult = withUnsafePointer(to: &address) { pointer -> Int32 in
    pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { sock in
      bind(fd, sock, socklen_t(MemoryLayout<sockaddr_un>.size))
    }
  }
  guard bindResult == 0 else {
    close(fd)
    fputs("helper: \(systemError("bind \(path)"))\n", stderr)
    return -1
  }
  guard chmod(path, 0o600) == 0 else {
    close(fd)
    unlink(path)
    fputs("helper: \(systemError("chmod socket"))\n", stderr)
    return -1
  }
  guard listen(fd, 1) == 0 else {
    close(fd)
    unlink(path)
    fputs("helper: \(systemError("listen"))\n", stderr)
    return -1
  }
  return fd
}

private func peerPID(_ fd: Int32) -> Int32? {
  var pid: Int32 = 0
  var length = socklen_t(MemoryLayout<Int32>.size)
  guard getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &pid, &length) == 0 else { return nil }
  var uid: uid_t = 0
  var gid: gid_t = 0
  guard getpeereid(fd, &uid, &gid) == 0, uid == getuid() else { return nil }
  return pid
}

private func acceptHost(_ listenFD: Int32, config: LaunchConfig) -> Int32 {
  let deadline = Date().addingTimeInterval(Double(config.acceptTimeoutMs) / 1000)
  while terminationRequested == 0 {
    let remaining = max(0, Int(deadline.timeIntervalSinceNow * 1000))
    if remaining == 0 { return -1 }
    var descriptor = pollfd(fd: listenFD, events: Int16(POLLIN), revents: 0)
    let ready = poll(&descriptor, 1, Int32(min(remaining, 100)))
    if ready < 0 {
      if errno == EINTR { continue }
      return -1
    }
    if ready == 0 { continue }
    if descriptor.revents & Int16(POLLIN) == 0 { return -1 }
    let hostFD = accept(listenFD, nil, nil)
    if hostFD < 0 {
      if errno == EINTR { continue }
      return -1
    }
    guard setNonBlocking(hostFD) else {
      close(hostFD)
      return -2
    }
    guard let pid = peerPID(hostFD), pid == config.hostPid else {
      logLine(config.logPath, "rejected peer PID")
      close(hostFD)
      return -2
    }
    guard let line = readLine(hostFD, maxBytes: maxHandshakeBytes, timeoutMs: config.handshakeTimeoutMs),
          let data = line.data(using: .utf8),
          let handshake = try? JSONDecoder().decode(Handshake.self, from: data) else {
      logLine(config.logPath, "invalid handshake")
      close(hostFD)
      return -2
    }
    guard handshake.protocolVersion == protocolVersion,
          constantTimeEqual(handshake.launchId, config.launchId),
          constantTimeEqual(handshake.token, config.token),
          handshake.hostPid == config.hostPid,
          handshake.hostPid == pid else {
      logLine(config.logPath, "handshake mismatch")
      close(hostFD)
      return -2
    }
    let response = Data("{\"protocolVersion\":1,\"ok\":true}\n".utf8)
    guard writeAll(hostFD, response, timeoutMs: config.handshakeTimeoutMs) else {
      close(hostFD)
      return -2
    }
    logLine(config.logPath, "handshake accepted")
    return hostFD
  }
  return -1
}

private struct ByteBuffer {
  private var storage: [UInt8] = []
  private var offset = 0

  var count: Int { storage.count - offset }
  var isEmpty: Bool { count == 0 }

  mutating func append(_ bytes: UnsafeRawBufferPointer) {
    storage.append(contentsOf: bytes)
  }

  mutating func consume(_ count: Int) {
    offset += count
    if offset >= 64 * 1024 && offset * 2 >= storage.count {
      storage.removeFirst(offset)
      offset = 0
    } else if offset == storage.count {
      storage.removeAll(keepingCapacity: false)
      offset = 0
    }
  }

  func withBytes<R>(_ body: (UnsafeRawBufferPointer) -> R) -> R {
    storage.withUnsafeBytes { pointer in
      let start = pointer.baseAddress?.advanced(by: offset)
      return body(UnsafeRawBufferPointer(start: start, count: count))
    }
  }
}

private func processGroupAlive(_ pgid: Int32) -> Bool {
  if kill(-pgid, 0) == 0 { return true }
  return errno != ESRCH
}

@discardableResult
private func cleanupChild(_ childPid: Int32, reaped: inout Bool) -> Int32? {
  guard childPid > 1 else { return nil }
  var finalStatus: Int32?
  if !reaped {
    var status: Int32 = 0
    if waitpid(childPid, &status, WNOHANG) == childPid {
      reaped = true
      finalStatus = status
    }
  }
  if processGroupAlive(childPid) {
    kill(-childPid, SIGTERM)
    let deadline = Date().addingTimeInterval(3)
    while Date() < deadline, processGroupAlive(childPid) {
      if !reaped {
        var status: Int32 = 0
        if waitpid(childPid, &status, WNOHANG) == childPid {
          reaped = true
          finalStatus = status
        }
      }
      usleep(20_000)
    }
    if processGroupAlive(childPid) {
      kill(-childPid, SIGKILL)
    }
  }
  if !reaped {
    var status: Int32 = 0
    while true {
      let result = waitpid(childPid, &status, 0)
      if result == childPid {
        reaped = true
        finalStatus = status
        continue
      }
      if result < 0 && errno == EINTR { continue }
      break
    }
  }
  return finalStatus
}

private func pump(_ hostFD: Int32, chromeInput: Int32, chromeOutput: Int32, childPid: Int32, logPath: String) -> Int32 {
  guard setNonBlocking(hostFD), setNonBlocking(chromeInput), setNonBlocking(chromeOutput) else {
    var reaped = false
    cleanupChild(childPid, reaped: &reaped)
    return 72
  }
  var hostToChrome = ByteBuffer()
  var chromeToHost = ByteBuffer()
  var chromeOpen = true
  var childReaped = false
  var childStatus: Int32 = 0

  while terminationRequested == 0 {
    var status: Int32 = 0
    let waited = waitpid(childPid, &status, WNOHANG)
    if waited == childPid {
      childReaped = true
      childStatus = status
    }

    var descriptors: [pollfd] = []
    let hostReadIndex = descriptors.count
    descriptors.append(pollfd(fd: hostFD, events: Int16(POLLIN), revents: 0))
    let hostWriteIndex = descriptors.count
    descriptors.append(pollfd(fd: hostFD, events: chromeToHost.isEmpty ? 0 : Int16(POLLOUT), revents: 0))
    let chromeWriteIndex = descriptors.count
    descriptors.append(pollfd(fd: chromeInput, events: hostToChrome.isEmpty ? 0 : Int16(POLLOUT), revents: 0))
    let chromeReadIndex = descriptors.count
    descriptors.append(pollfd(fd: chromeOpen ? chromeOutput : -1, events: chromeOpen ? Int16(POLLIN) : 0, revents: 0))

    let ready = poll(&descriptors, nfds_t(descriptors.count), 100)
    if ready < 0 {
      if errno == EINTR { continue }
      break
    }
    if ready == 0 { continue }

    if descriptors[hostReadIndex].revents & Int16(POLLIN | POLLHUP | POLLERR) != 0 {
      var shouldDisconnect = false
      while true {
        var chunk = [UInt8](repeating: 0, count: ioChunkBytes)
        let count = chunk.withUnsafeMutableBytes { read(hostFD, $0.baseAddress, $0.count) }
        if count > 0 {
          if hostToChrome.count + count > maxPumpBufferBytes {
            logLine(logPath, "host-to-Chromium buffer exceeded")
            shouldDisconnect = true
            break
          }
          chunk.withUnsafeBytes { bytes in
            hostToChrome.append(UnsafeRawBufferPointer(start: bytes.baseAddress, count: count))
          }
          continue
        }
        if count == 0 {
          shouldDisconnect = true
          break
        }
        if errno == EINTR { continue }
        if errno == EAGAIN || errno == EWOULDBLOCK { break }
        shouldDisconnect = true
        break
      }
      if shouldDisconnect { break }
    }

    if descriptors[chromeReadIndex].revents & Int16(POLLIN | POLLHUP | POLLERR) != 0, chromeOpen {
      while true {
        var chunk = [UInt8](repeating: 0, count: ioChunkBytes)
        let count = chunk.withUnsafeMutableBytes { read(chromeOutput, $0.baseAddress, $0.count) }
        if count > 0 {
          if chromeToHost.count + count > maxPumpBufferBytes {
            shouldTerminateForBackpressure()
            break
          }
          chunk.withUnsafeBytes { bytes in
            chromeToHost.append(UnsafeRawBufferPointer(start: bytes.baseAddress, count: count))
          }
          continue
        }
        if count == 0 {
          chromeOpen = false
          break
        }
        if errno == EINTR { continue }
        if errno == EAGAIN || errno == EWOULDBLOCK { break }
        chromeOpen = false
        break
      }
    }

    if !hostToChrome.isEmpty, descriptors[chromeWriteIndex].revents & Int16(POLLOUT) != 0 {
      let count = hostToChrome.withBytes { write(chromeInput, $0.baseAddress, $0.count) }
      if count > 0 {
        hostToChrome.consume(count)
      } else if count < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR {
        break
      }
    }

    if !chromeToHost.isEmpty, descriptors[hostWriteIndex].revents & Int16(POLLOUT) != 0 {
      let count = chromeToHost.withBytes { write(hostFD, $0.baseAddress, $0.count) }
      if count > 0 {
        chromeToHost.consume(count)
      } else if count < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR {
        break
      }
    }

    if !chromeOpen && chromeToHost.isEmpty {
      shutdown(hostFD, SHUT_WR)
      break
    }
  }

  if let status = cleanupChild(childPid, reaped: &childReaped) {
    childStatus = status
  }
  guard childReaped else { return 1 }
  logLine(logPath, "Chromium wait status=\(childStatus)")
  if (childStatus & 0x7f) == 0 { return Int32((childStatus >> 8) & 0xff) }
  return 128 + (childStatus & 0x7f)
}

private func shouldTerminateForBackpressure() {
  terminationRequested = 1
}

private func removeOwnedRuntimeFiles(_ config: LaunchConfig) {
  unlink(config.socketPath)
  unlink(config.readyPath)
  unlink(config.spawnPath)
}

private func runChromiumWrapper(_ arguments: [String]) -> Int32 {
  guard arguments.count == 6,
        arguments[1] == "--chromium-wrapper",
        arguments[2] == "--config",
        arguments[4] == "--helper-pid",
        let helperPid = Int32(arguments[5]) else {
    fputs("helper: invalid Chromium wrapper arguments\n", stderr)
    return 64
  }
  let configPath = arguments[3]
  _ = secureStat(configPath, expectedMode: 0o600)
  guard let data = FileManager.default.contents(atPath: configPath),
        let config = try? JSONDecoder().decode(LaunchConfig.self, from: data) else {
    fputs("helper: wrapper cannot read launch config\n", stderr)
    return 64
  }
  guard helperPid == getppid() else {
    fputs("helper: Chromium wrapper parent PID mismatch\n", stderr)
    return 65
  }
  validateConfig(config)
  logLine(config.logPath, "Chromium wrapper validated pid=\(getpid())")
  guard getpgid(getpid()) == getpid() else {
    fputs("helper: Chromium wrapper is not its process-group leader\n", stderr)
    return 72
  }
  let record = SpawnRecord(
    protocolVersion: protocolVersion,
    launchId: config.launchId,
    token: config.token,
    hostPid: config.hostPid,
    helperPid: helperPid,
    chromiumPid: getpid(),
    processGroupId: getpid(),
    chromiumPath: config.chromiumPath,
    spawnedAtMs: nowMs()
  )
  guard writeJSONAtomically(config.spawnPath, record) else { return 71 }
  logLine(config.logPath, "Chromium wrapper recorded pid=\(getpid())")
  if kill(helperPid, 0) != 0 {
    return 65
  }
  let executable = config.chromiumLauncherPath ?? config.chromiumPath
  let prefix = config.chromiumLauncherPath == nil ? [] : ["--helper-pid", String(helperPid), config.chromiumPath]
  var argv = ([executable] + prefix + config.chromiumArgs).map { strdup($0) }
  argv.append(nil)
  defer {
    for pointer in argv {
      if let pointer { free(pointer) }
    }
  }
  logLine(config.logPath, "Chromium wrapper exec pid=\(getpid()) launcher=\(config.chromiumLauncherPath ?? "none")")
  let result = executable.withCString { path in
    argv.withUnsafeMutableBufferPointer { arguments in
      execv(path, arguments.baseAddress)
    }
  }
  errno = result
  fputs("helper: \(systemError("execv Chromium"))\n", stderr)
  return 72
}

private func run() -> Int32 {
  signal(SIGPIPE, SIG_IGN)
  signal(SIGTERM, terminationHandler)
  signal(SIGINT, terminationHandler)
  signal(SIGHUP, terminationHandler)

  let arguments = CommandLine.arguments
  if arguments.count > 1 && arguments[1] == "--chromium-wrapper" {
    return runChromiumWrapper(arguments)
  }
  guard arguments.count == 3, arguments[1] == "--config" else {
    fputs("helper: usage: SandboxChromiumHelper --config <path>\n", stderr)
    return 64
  }
  let configPath = arguments[2]
  _ = secureStat(configPath, expectedMode: 0o600)
  guard let data = FileManager.default.contents(atPath: configPath),
        let config = try? JSONDecoder().decode(LaunchConfig.self, from: data) else {
    fputs("helper: cannot read launch config\n", stderr)
    return 64
  }
  validateConfig(config)
  logLine(config.logPath, "helper starting pid=\(getpid())")

  let spawned = spawnChromium(config)
  logLine(config.logPath, "Chromium spawned pid=\(spawned.child)")
  let spawnRecord = SpawnRecord(
    protocolVersion: protocolVersion,
    launchId: config.launchId,
    token: config.token,
    hostPid: config.hostPid,
    helperPid: getpid(),
    chromiumPid: spawned.child,
    processGroupId: spawned.child,
    chromiumPath: config.chromiumPath,
    spawnedAtMs: nowMs()
  )
  guard writeJSONAtomically(config.spawnPath, spawnRecord) else {
    var childReaped = false
    cleanupChild(spawned.child, reaped: &childReaped)
    close(spawned.input)
    close(spawned.output)
    removeOwnedRuntimeFiles(config)
    return 71
  }

  let listenFD = createListeningSocket(config.socketPath)
  guard listenFD >= 0 else {
    var childReaped = false
    cleanupChild(spawned.child, reaped: &childReaped)
    close(spawned.input)
    close(spawned.output)
    removeOwnedRuntimeFiles(config)
    return 73
  }
  let readyRecord = ReadyRecord(
    protocolVersion: protocolVersion,
    launchId: config.launchId,
    token: config.token,
    hostPid: config.hostPid,
    helperPid: getpid(),
    chromiumPid: spawned.child,
    processGroupId: spawned.child,
    chromiumPath: config.chromiumPath,
    socketPath: config.socketPath,
    readyAtMs: nowMs()
  )
  guard writeJSONAtomically(config.readyPath, readyRecord) else {
    close(listenFD)
    var childReaped = false
    cleanupChild(spawned.child, reaped: &childReaped)
    close(spawned.input)
    close(spawned.output)
    removeOwnedRuntimeFiles(config)
    return 71
  }

  let hostFD = acceptHost(listenFD, config: config)
  close(listenFD)
  var childReaped = false
  if hostFD < 0 {
    cleanupChild(spawned.child, reaped: &childReaped)
    removeOwnedRuntimeFiles(config)
    logLine(config.logPath, "helper rejected or timed out before Host handshake")
    return hostFD == -2 ? 65 : 66
  }

  let result = pump(hostFD, chromeInput: spawned.input, chromeOutput: spawned.output, childPid: spawned.child, logPath: config.logPath)
  close(hostFD)
  close(spawned.input)
  close(spawned.output)
  removeOwnedRuntimeFiles(config)
  logLine(config.logPath, "helper exiting result=\(result)")
  return result
}

exit(run())
