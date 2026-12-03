package com.epubstart.reader

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.util.Log
import androidx.activity.result.ActivityResult
import org.json.JSONArray
import org.json.JSONObject
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class UriArgs {
    lateinit var sourceLocator: String
}

@InvokeArg
class ComicRelativeArgs {
    lateinit var sourceLocator: String
    lateinit var relativePath: String
}

@TauriPlugin
class EpubSafPlugin(private val activity: Activity) : Plugin(activity) {
    // 最近打开过的漫画文件夹：相对路径 -> SAF document id。翻页时不用每次重扫。
    private data class TreeFile(val documentId: String, val size: Long, val modified: Long)

    private val treeIndexLock = Any()
    private val treeIndexes = LinkedHashMap<String, Map<String, TreeFile>>()
    @Command
    fun pickImportSources(invoke: Invoke) {
        Log.d("EpubSafPlugin", "[BOOK-IMPORT] pickImportSources: launching ACTION_OPEN_DOCUMENT")
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
            putExtra(
                Intent.EXTRA_MIME_TYPES,
                arrayOf(
                    "application/epub+zip",
                    "text/plain",
                    "application/zip",
                    "application/x-cbz",
                    "application/vnd.comicbook+zip",
                    "application/octet-stream",
                ),
            )
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
        }
        startActivityForResult(invoke, intent, "pickEpubResult")
    }

    @Command
    fun pickEpub(invoke: Invoke) {
        Log.d("EpubSafPlugin", "[EPUB-IMPORT] pickEpub: launching ACTION_OPEN_DOCUMENT")
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
            putExtra(
                Intent.EXTRA_MIME_TYPES,
                arrayOf("application/epub+zip", "application/zip", "application/octet-stream"),
            )
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
        }
        startActivityForResult(invoke, intent, "pickEpubResult")
    }

    @ActivityCallback
    fun pickEpubResult(invoke: Invoke, result: ActivityResult) {
        Log.d("EpubSafPlugin", "[EPUB-IMPORT] pickEpubResult: resultCode=" + result.resultCode)
        if (result.resultCode == Activity.RESULT_CANCELED) {
            invoke.resolve(JSObject().apply { put("cancelled", true) })
            return
        }
        if (result.resultCode != Activity.RESULT_OK) {
            invoke.reject("Android document picker failed")
            return
        }

        val uri = result.data?.data
        if (uri == null) {
            invoke.reject("Android document picker returned no URI")
            return
        }

        try {
            val returnedFlags = result.data?.flags ?: 0
            if (returnedFlags and Intent.FLAG_GRANT_READ_URI_PERMISSION == 0) {
                invoke.reject("Document provider did not grant read permission")
                return
            }
            activity.contentResolver.takePersistableUriPermission(
                uri,
                Intent.FLAG_GRANT_READ_URI_PERMISSION,
            )
            invoke.resolve(JSObject().apply {
                put("cancelled", false)
                put("sourceLocator", uri.toString())
            })
        } catch (error: SecurityException) {
            invoke.reject("Could not persist document read permission")
        }
    }

    @Command
    fun inspectUri(invoke: Invoke) {
        Log.d("EpubSafPlugin", "[EPUB-IMPORT] inspectUri: start")
        val uri = parsePersistedUri(invoke) ?: return
        try {
            var size = 0L
            var lastModified = 0L
            var displayName: String? = null
            activity.contentResolver.query(uri, null, null, null, null)?.use { cursor ->
                if (!cursor.moveToFirst()) {
                    invoke.reject("Document provider returned no metadata")
                    return
                }
                val sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE)
                if (sizeIndex >= 0 && !cursor.isNull(sizeIndex)) {
                    size = cursor.getLong(sizeIndex).coerceAtLeast(0L)
                }
                val nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (nameIndex >= 0 && !cursor.isNull(nameIndex)) {
                    displayName = cursor.getString(nameIndex)
                }
                val modifiedIndex =
                    cursor.getColumnIndex(DocumentsContract.Document.COLUMN_LAST_MODIFIED)
                if (modifiedIndex >= 0 && !cursor.isNull(modifiedIndex)) {
                    lastModified = cursor.getLong(modifiedIndex).coerceAtLeast(0L)
                }
            } ?: run {
                invoke.reject("Document provider is unavailable")
                return
            }

            activity.contentResolver.openFileDescriptor(uri, "r")?.use { }
                ?: run {
                    invoke.reject("Document cannot be opened")
                    return
                }

            invoke.resolve(JSObject().apply {
                put("fileSizeBytes", size)
                put("lastModifiedTs", lastModified)
                put("displayName", displayName)
            })
            Log.d("EpubSafPlugin", "[EPUB-IMPORT] inspectUri: ok size=" + size)
        } catch (error: Exception) {
            Log.d("EpubSafPlugin", "[EPUB-IMPORT] inspectUri: FAILED " + error)
            invoke.reject("Document is no longer accessible")
        }
    }

    @Command
    fun openReadFd(invoke: Invoke) {
        Log.d("EpubSafPlugin", "[EPUB-IMPORT] openReadFd: start")
        val uri = parsePersistedUri(invoke) ?: return
        try {
            val descriptor = activity.contentResolver.openFileDescriptor(uri, "r")
            if (descriptor == null) {
                invoke.reject("Document cannot be opened")
                return
            }
            val fd = descriptor.detachFd()
            descriptor.close()
            invoke.resolve(JSObject().apply { put("fd", fd) })
            Log.d("EpubSafPlugin", "[EPUB-IMPORT] openReadFd: ok fd=" + fd)
        } catch (error: Exception) {
            Log.d("EpubSafPlugin", "[EPUB-IMPORT] openReadFd: FAILED " + error)
            invoke.reject("Document cannot be opened")
        }
    }

    @Command
    fun releasePermission(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(UriArgs::class.java)
        } catch (error: Exception) {
            invoke.reject("Invalid content URI")
            return
        }
        val uri = Uri.parse(args.sourceLocator)
        try {
            activity.contentResolver.releasePersistableUriPermission(
                uri,
                Intent.FLAG_GRANT_READ_URI_PERMISSION,
            )
            invoke.resolve(JSObject().apply { put("released", true) })
        } catch (error: SecurityException) {
            invoke.resolve(JSObject().apply { put("released", false) })
        }
    }

    @Command
    fun pickComicTree(invoke: Invoke) {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
            addFlags(Intent.FLAG_GRANT_PREFIX_URI_PERMISSION)
        }
        startActivityForResult(invoke, intent, "pickComicTreeResult")
    }

    @ActivityCallback
    fun pickComicTreeResult(invoke: Invoke, result: ActivityResult) {
        if (result.resultCode == Activity.RESULT_CANCELED) {
            invoke.resolve(JSObject().apply { put("cancelled", true) })
            return
        }
        if (result.resultCode != Activity.RESULT_OK) {
            invoke.reject("Android folder picker failed")
            return
        }
        val uri = result.data?.data
        if (uri == null) {
            invoke.reject("Android folder picker returned no URI")
            return
        }
        try {
            val returnedFlags = result.data?.flags ?: 0
            if (returnedFlags and Intent.FLAG_GRANT_READ_URI_PERMISSION == 0) {
                invoke.reject("Document provider did not grant read permission")
                return
            }
            activity.contentResolver.takePersistableUriPermission(
                uri,
                Intent.FLAG_GRANT_READ_URI_PERMISSION,
            )
            invoke.resolve(JSObject().apply {
                put("cancelled", false)
                put("sourceLocator", uri.toString())
            })
        } catch (error: SecurityException) {
            invoke.reject("Could not persist folder read permission")
        }
    }

    @Command
    fun inspectComicTree(invoke: Invoke) {
        val uri = parsePersistedUri(invoke) ?: return
        try {
            val rootId = DocumentsContract.getTreeDocumentId(uri)
            val rootDoc = DocumentsContract.buildDocumentUriUsingTree(uri, rootId)
            var displayName: String? = null
            var modified = 0L
            activity.contentResolver.query(
                rootDoc,
                arrayOf(
                    DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                    DocumentsContract.Document.COLUMN_LAST_MODIFIED,
                ),
                null,
                null,
                null,
            )?.use { cursor ->
                if (cursor.moveToFirst()) {
                    displayName = cursor.getString(0)
                    if (!cursor.isNull(1)) modified = cursor.getLong(1).coerceAtLeast(0L)
                }
            } ?: run {
                invoke.reject("Document provider is unavailable")
                return
            }
            invoke.resolve(JSObject().apply {
                put("fileSizeBytes", 0)
                put("lastModifiedTs", modified)
                put("displayName", displayName)
            })
        } catch (error: Exception) {
            invoke.reject("Comic folder is no longer accessible")
        }
    }

    @Command
    fun listComicTree(invoke: Invoke) {
        val uri = parsePersistedUri(invoke) ?: return
        try {
            // 每次列目录都重扫。缓存只给随后的翻页用，避免用户增删话之后还看到旧列表。
            val index = indexTree(uri, refresh = true)
            val json = JSONArray()
            for ((path, file) in index) {
                val item = JSONObject()
                item.put("path", path)
                item.put("size", file.size)
                item.put("modified", file.modified)
                json.put(item)
            }
            invoke.resolve(JSObject().apply { put("entriesJson", json.toString()) })
        } catch (error: Exception) {
            invoke.reject("Comic folder cannot be listed")
        }
    }

    @Command
    fun openComicRelative(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(ComicRelativeArgs::class.java)
        } catch (error: Exception) {
            invoke.reject("Invalid comic path")
            return
        }
        val uri = Uri.parse(args.sourceLocator)
        if (uri.scheme != "content" || args.relativePath.contains("..")) {
            invoke.reject("Comic path is not safe")
            return
        }
        try {
            val documentId = documentFor(uri, args.relativePath)?.documentId
            if (documentId == null) {
                invoke.reject("Comic page was not found")
                return
            }
            val documentUri = DocumentsContract.buildDocumentUriUsingTree(uri, documentId)
            val descriptor = activity.contentResolver.openFileDescriptor(documentUri, "r")
            if (descriptor == null) {
                invoke.reject("Comic page cannot be opened")
                return
            }
            val fd = descriptor.detachFd()
            descriptor.close()
            invoke.resolve(JSObject().apply { put("fd", fd) })
        } catch (error: Exception) {
            invoke.reject("Comic page cannot be opened")
        }
    }

    private fun documentFor(treeUri: Uri, relativePath: String): TreeFile? {
        indexTree(treeUri, refresh = false)[relativePath]?.let { return it }
        return indexTree(treeUri, refresh = true)[relativePath]
    }

    private fun indexTree(treeUri: Uri, refresh: Boolean): Map<String, TreeFile> {
        val key = treeUri.toString()
        if (!refresh) {
            synchronized(treeIndexLock) {
                treeIndexes[key]?.let { return it }
            }
        }
        val built = LinkedHashMap<String, TreeFile>()
        val rootId = DocumentsContract.getTreeDocumentId(treeUri)
        walkTree(treeUri, rootId, "", 0, built)
        synchronized(treeIndexLock) {
            if (treeIndexes.size >= 8) {
                val oldest = treeIndexes.keys.firstOrNull()
                if (oldest != null) treeIndexes.remove(oldest)
            }
            treeIndexes[key] = built
        }
        return built
    }

    private fun walkTree(
        treeUri: Uri,
        parentId: String,
        prefix: String,
        depth: Int,
        out: MutableMap<String, TreeFile>,
    ) {
        if (depth > 6 || out.size > 20000) return
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentId)
        activity.contentResolver.query(
            children,
            arrayOf(
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE,
                DocumentsContract.Document.COLUMN_SIZE,
                DocumentsContract.Document.COLUMN_LAST_MODIFIED,
            ),
            null,
            null,
            null,
        )?.use { cursor ->
            val idIndex = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DOCUMENT_ID)
            val nameIndex = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
            val mimeIndex = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_MIME_TYPE)
            val sizeIndex = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_SIZE)
            val modifiedIndex = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_LAST_MODIFIED)
            while (cursor.moveToNext()) {
                if (out.size > 20000) return
                val name = if (nameIndex >= 0) cursor.getString(nameIndex) else null
                val documentId = if (idIndex >= 0) cursor.getString(idIndex) else null
                if (name.isNullOrEmpty() || documentId.isNullOrEmpty()) continue
                if (name.startsWith(".") || name.equals("__MACOSX", ignoreCase = true)) continue
                if (name.contains("/") || name.contains("\\") || name == "..") continue
                val relative = if (prefix.isEmpty()) name else "$prefix/$name"
                val mime = if (mimeIndex >= 0) cursor.getString(mimeIndex) else null
                if (mime == DocumentsContract.Document.MIME_TYPE_DIR) {
                    walkTree(treeUri, documentId, relative, depth + 1, out)
                } else {
                    val size = if (sizeIndex >= 0 && !cursor.isNull(sizeIndex)) cursor.getLong(sizeIndex).coerceAtLeast(0L) else 0L
                    val modified = if (modifiedIndex >= 0 && !cursor.isNull(modifiedIndex)) cursor.getLong(modifiedIndex).coerceAtLeast(0L) else 0L
                    out[relative] = TreeFile(documentId, size, modified)
                }
            }
        }
    }

    private fun parsePersistedUri(invoke: Invoke): Uri? {
        val args = try {
            invoke.parseArgs(UriArgs::class.java)
        } catch (error: Exception) {
            invoke.reject("Invalid content URI")
            return null
        }
        val uri = Uri.parse(args.sourceLocator)
        if (uri.scheme != "content") {
            invoke.reject("Source is not a content URI")
            return null
        }
        val hasPermission = activity.contentResolver.persistedUriPermissions.any {
            it.uri == uri && it.isReadPermission
        }
        if (!hasPermission) {
            invoke.reject("Persisted read permission is missing")
            return null
        }
        return uri
    }
}
