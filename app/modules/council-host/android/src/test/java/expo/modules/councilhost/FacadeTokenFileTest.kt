package expo.modules.councilhost

import java.io.File
import java.nio.file.Files
import java.nio.file.attribute.PosixFilePermission
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class FacadeTokenFileTest {
  @get:Rule
  val externalFiles = TemporaryFolder()

  @Test
  fun writesTokenWithTrailingNewline() {
    publishFacadeToken("dummy-first") { externalFiles.root }

    assertEquals("dummy-first\n", File(externalFiles.root, "facade-token.txt").readText())
  }

  @Test
  fun publishesAFileReadableByOtherUsers() {
    publishFacadeToken("dummy-first") { externalFiles.root }

    val path = File(externalFiles.root, "facade-token.txt").toPath()
    org.junit.Assume.assumeTrue(Files.getFileStore(path).supportsFileAttributeView("posix"))
    assertTrue(Files.getPosixFilePermissions(path).contains(PosixFilePermission.OTHERS_READ))
  }

  @Test
  fun replacesThePreviousTokenOnRestart() {
    publishFacadeToken("dummy-first-longer") { externalFiles.root }
    publishFacadeToken("dummy-next") { externalFiles.root }

    assertEquals("dummy-next\n", File(externalFiles.root, "facade-token.txt").readText())
  }

  @Test
  fun toleratesUnavailableExternalStorage() {
    publishFacadeToken("dummy-first") { null }
    publishFacadeToken("dummy-first") { throw SecurityException("external storage unavailable") }
  }

  @Test
  fun toleratesFailureToCreateAFile() {
    val unavailableDirectory = File(externalFiles.root, "missing")

    publishFacadeToken("dummy-first") { unavailableDirectory }
  }

  @Test
  fun removesTheTemporaryFileWhenReplacementFails() {
    externalFiles.newFolder("facade-token.txt")

    publishFacadeToken("dummy-first") { externalFiles.root }

    assertEquals(listOf("facade-token.txt"), externalFiles.root.list()!!.toList())
  }
}
