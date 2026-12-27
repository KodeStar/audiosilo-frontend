// The session token (decision 11): sealed with a non-exportable Android Keystore AES-GCM key and
// kept in noBackupFilesDir, so it never leaves this watch (the Apple Watch's keychain item with
// `ThisDeviceOnly`). Nothing else secret is kept.
package app.audiosilo.wear.storage

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import app.audiosilo.wear.core.Account
import app.audiosilo.wear.core.JsonFile
import app.audiosilo.wear.core.JsonLoad
import java.io.File
import java.io.FileDescriptor
import java.nio.file.Files as NioFiles
import java.io.FileOutputStream
import java.io.IOException
import javax.crypto.BadPaddingException
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Seals and opens the token's bytes (the Keystore key on the watch; a plain key in the tests). */
interface TokenCipher {
  fun seal(plain: ByteArray): ByteArray

  /** Throws when the bytes do not open (another key, or tampered). */
  fun open(sealed: ByteArray): ByteArray
}

/** AES-256-GCM under an Android Keystore key that never leaves the secure hardware. */
class KeystoreCipher(private val alias: String = ALIAS) : TokenCipher {
  /**
   * One at a time: two threads that find no key at once (a sign-in's record and a pass) would each make
   * one, and the bytes sealed by the first would never open.
   */
  @Synchronized
  private fun key(): SecretKey {
    val ks = KeyStore.getInstance(KEYSTORE).apply { load(null) }
    (ks.getKey(alias, null) as? SecretKey)?.let { return it }
    val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
    gen.init(
      KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(256)
        .build()
    )
    return gen.generateKey()
  }

  override fun seal(plain: ByteArray): ByteArray = sealWith(key(), plain)

  override fun open(sealed: ByteArray): ByteArray = openWith(key(), sealed)

  companion object {
    const val KEYSTORE = "AndroidKeyStore"
    const val ALIAS = "audiosilo.session"
    private const val TRANSFORM = "AES/GCM/NoPadding"
    private const val IV_BYTES = 12
    private const val TAG_BITS = 128

    /** The IV (the cipher's own, 12 bytes) followed by the ciphertext and its tag. */
    fun sealWith(key: SecretKey, plain: ByteArray): ByteArray {
      val c = Cipher.getInstance(TRANSFORM)
      c.init(Cipher.ENCRYPT_MODE, key)
      val iv = c.iv
      check(iv.size == IV_BYTES) { "unexpected IV size ${iv.size}" }
      return iv + c.doFinal(plain)
    }

    fun openWith(key: SecretKey, sealed: ByteArray): ByteArray {
      if (sealed.size < IV_BYTES + TAG_BITS / 8) throw BadPaddingException("sealed token too short")
      val c = Cipher.getInstance(TRANSFORM)
      c.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, sealed, 0, IV_BYTES))
      return c.doFinal(sealed, IV_BYTES, sealed.size - IV_BYTES)
    }
  }
}

/** Thread-safe. `sync`: a written file's bytes to the disk (the tests' seam). */
class TokenStore(
  private val file: File,
  private val cipher: TokenCipher,
  private val sync: (FileDescriptor) -> Unit = FileDescriptor::sync,
) {
  /**
   * The token once opened, for this process: every request asks for it, and opening it is a trip
   * to the Keystore each time. Only this store writes the file, and Start over moves it only in
   * `holding`, so it is never stale. Volatile: `load` answers with it without the lock, which
   * `keepAccount` holds through a synced write while the main thread asks for the token.
   */
  @Volatile private var opened: String? = null

  /** An empty session file marks an explicit sign-out whose account files still need removing. */
  val signOutPending: Boolean
    @Synchronized get() = file.isFile && file.length() == 0L

  /**
   * Revoke in place. Truncation needs no new data block, even if the directory refuses unlinks.
   * True once the file is empty, synced or not (fe#459): its token is gone, so a false here would
   * have the watch say it is still signed in.
   */
  @Synchronized
  fun beginSignOut(): Boolean {
    if (load() == JsonLoad.Unreadable) return false
    opened = null
    if (signOutPending) return true
    return try {
      FileOutputStream(file).use { sync(it.fd) }
      true
    } catch (_: IOException) {
      signOutPending
    }
  }

  /**
   * No token is read or written meanwhile (Start over moves the file aside, and back if it reads). One
   * opened before is gone with its file.
   */
  @Synchronized
  fun <T> holding(work: () -> T): T =
    try {
      work()
    } finally {
      if (JsonFile.gone(file)) opened = null
    }

  /** On relaunch the account file identifies whose listening the token can send. Keep it first. */
  @Synchronized
  fun startSession(account: Account, accountFile: JsonFile<Account>, token: String): Boolean =
    load() != JsonLoad.Unreadable && accountFile.load() != JsonLoad.Unreadable && accountFile.write(account) && setToken(token)

  /**
   * Keep what is now known of the signed-in account (its addresses, its name). Only while the
   * account on the disk is the same sign-in's: this runs off the main thread, and a sign-out or
   * another sign-in meanwhile owns the file (each takes this lock first). False: nothing written.
   */
  @Synchronized
  fun keepAccount(account: Account, accountFile: JsonFile<Account>): Boolean {
    if (signOutPending) return false
    val owner = accountFile.read() ?: return false
    return owner.sameSignIn(account) && accountFile.write(account)
  }

  /** Remove the account file, never between `keepAccount`'s look at it and its write, which would put it back. */
  @Synchronized
  fun dropAccount(accountFile: JsonFile<Account>): Boolean = accountFile.write(null)

  /** The token, or null when there is none or it no longer opens (the key went with a reset). */
  fun token(): String? = (load() as? JsonLoad.Value)?.value

  fun load(): JsonLoad<String> = opened?.let { JsonLoad.Value(it) } ?: read()

  @Synchronized
  private fun read(): JsonLoad<String> {
    opened?.let { return JsonLoad.Value(it) }
    val sealed = try {
      file.readBytes()
    } catch (_: Exception) {
      // The stores' one rule (`JsonFile.gone`), which the storage wait's Start over moves by.
      return if (JsonFile.gone(file)) JsonLoad.Missing else JsonLoad.Unreadable
    }
    if (sealed.isEmpty()) return JsonLoad.Missing // sign-out marker
    // Only the file read decides Unreadable. Bytes that read but do not open (a key reset, a
    // Keystore that refuses) count as no token, as before: setup shows and a re-pair recovers,
    // where a wait would never end on a Keystore that stays broken.
    return try {
      JsonLoad.Value(cipher.open(sealed).decodeToString().also { opened = it })
    } catch (_: Exception) {
      JsonLoad.Corrupt
    }
  }

  /**
   * Keep the token (null deletes it). Returns whether it was kept. Written beside and moved in, so
   * a token that could not be replaced stays and a failed sign-in again loses nothing.
   */
  @Synchronized
  fun setToken(token: String?): Boolean {
    if (load() == JsonLoad.Unreadable) return false
    if (token == null) {
      opened = null
      return file.delete() || NioFiles.notExists(file.toPath())
    }
    return try {
      // Synced: a power cut must not bring back the empty sign-out marker (`signOutPending`), which
      // a launch reads as a sign-out and removes the new account's listening.
      JsonFile.atomicWrite(file, cipher.seal(token.toByteArray(Charsets.UTF_8)), durable = true)
      opened = token
      true
    } catch (_: Exception) {
      false
    }
  }
}
