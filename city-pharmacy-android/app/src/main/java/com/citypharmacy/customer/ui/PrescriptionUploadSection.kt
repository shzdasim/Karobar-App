package com.citypharmacy.customer.ui

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.ErrorOutline
import androidx.compose.material.icons.filled.PhotoCamera
import androidx.compose.material.icons.filled.PhotoLibrary
import androidx.compose.material.icons.filled.PictureAsPdf
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.FileProvider
import coil.compose.AsyncImage
import com.citypharmacy.customer.data.PrescriptionFileRules
import com.citypharmacy.customer.model.PrescriptionAttachment
import com.citypharmacy.customer.model.PrescriptionUploadState
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Prescription attachment picker + upload list, shown at checkout only
 * when the cart contains a controlled (narcotic) medicine.
 *
 * Sources (all ActivityResult contracts, no storage/camera permission):
 *  - camera: TakePicture into a private file exposed via FileProvider
 *  - gallery: PickMultipleVisualMedia (add) / PickVisualMedia (replace)
 *  - PDF: OpenMultipleDocuments (add) / OpenDocument (replace),
 *    filtered to application/pdf
 * Type/size/count validation and the upload itself live in the
 * ViewModel/repository; this section only renders state and forwards
 * picked Uris.
 */
@Composable
fun PrescriptionUploadSection(
    attachments: List<PrescriptionAttachment>,
    error: String?,
    onAddFiles: (uris: List<Uri>, localPath: String?, fallbackContentType: String?) -> Unit,
    onReplaceFile: (attachmentId: String, uri: Uri, localPath: String?, fallbackContentType: String?) -> Unit,
    onRemoveFile: (attachmentId: String) -> Unit,
    onRetryUpload: (attachmentId: String) -> Unit,
    onCancelUpload: (attachmentId: String) -> Unit,
    onClearError: () -> Unit,
    /** Phase 4 tab: big Gallery / Camera tiles instead of one button. */
    showSourceTiles: Boolean = false,
) {
    val context = LocalContext.current
    var showSourcePicker by remember { mutableStateOf(false) }
    // Non-null while the source picker / a launcher is replacing this file.
    var replaceTargetId by rememberSaveable { mutableStateOf<String?>(null) }
    var pendingCameraUri by rememberSaveable { mutableStateOf<String?>(null) }
    var pendingCameraPath by rememberSaveable { mutableStateOf<String?>(null) }
    var cameraError by remember { mutableStateOf<String?>(null) }

    fun deliver(uris: List<Uri>, localPath: String? = null, fallbackContentType: String? = null) {
        val target = replaceTargetId
        replaceTargetId = null
        if (uris.isEmpty()) return
        if (target != null) {
            onReplaceFile(target, uris.first(), localPath, fallbackContentType)
        } else {
            onAddFiles(uris, localPath, fallbackContentType)
        }
    }

    val cameraLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.TakePicture()
    ) { saved ->
        val uri = pendingCameraUri?.let { Uri.parse(it) }
        val path = pendingCameraPath
        pendingCameraUri = null
        pendingCameraPath = null
        val file = path?.let { File(it) }
        if (saved && uri != null && file != null && file.length() > 0L) {
            deliver(listOf(uri), localPath = path, fallbackContentType = "image/jpeg")
        } else {
            // Cancelled or empty capture: remove the temp file, keep any
            // attachment that was being replaced.
            file?.delete()
            replaceTargetId = null
        }
    }
    val galleryMultipleLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.PickMultipleVisualMedia(PrescriptionFileRules.MAX_FILES)
    ) { uris -> deliver(uris) }
    val gallerySingleLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.PickVisualMedia()
    ) { uri -> deliver(listOfNotNull(uri)) }
    val pdfMultipleLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.OpenMultipleDocuments()
    ) { uris -> deliver(uris) }
    val pdfSingleLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.OpenDocument()
    ) { uri -> deliver(listOfNotNull(uri)) }

    fun launchCamera() {
        cameraError = null
        try {
            val dir = File(context.filesDir, "prescription_captures").apply { mkdirs() }
            val stamp = SimpleDateFormat("yyyyMMdd_HHmmss", Locale.US).format(Date())
            val file = File(dir, "prescription_$stamp.jpg")
            val uri = FileProvider.getUriForFile(
                context, "${context.packageName}.fileprovider", file
            )
            pendingCameraUri = uri.toString()
            pendingCameraPath = file.absolutePath
            cameraLauncher.launch(uri)
        } catch (e: Exception) {
            pendingCameraUri = null
            pendingCameraPath = null
            replaceTargetId = null
            cameraError = "Camera could not be opened. Choose from gallery or attach a PDF instead."
        }
    }

    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text("Prescription photo / PDF *", fontWeight = FontWeight.Bold, fontSize = 14.sp)
            Text(
                "${attachments.size} of ${PrescriptionFileRules.MAX_FILES} attached",
                fontSize = 12.sp, color = CityMuted,
            )
        }
        Text(
            "Attach up to ${PrescriptionFileRules.MAX_FILES} clear files " +
                "(JPG, PNG or WebP photo, or PDF up to 3 MB). Photos are " +
                "compressed on your phone, then upload privately for the " +
                "pharmacy — no public link is created.",
            fontSize = 12.sp, color = CityMuted,
        )

        attachments.forEach { attachment ->
            PrescriptionAttachmentRow(
                attachment = attachment,
                onReplace = {
                    replaceTargetId = attachment.id
                    showSourcePicker = true
                },
                onRemove = { onRemoveFile(attachment.id) },
                onRetry = { onRetryUpload(attachment.id) },
                onCancel = { onCancelUpload(attachment.id) },
            )
        }

        if (showSourceTiles) {
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                SourceTile(
                    icon = Icons.Filled.PhotoLibrary,
                    label = "Gallery",
                    enabled = attachments.size < PrescriptionFileRules.MAX_FILES,
                    modifier = Modifier.weight(1f),
                ) {
                    replaceTargetId = null
                    galleryMultipleLauncher.launch(
                        PickVisualMediaRequest(
                            ActivityResultContracts.PickVisualMedia.ImageOnly
                        )
                    )
                }
                SourceTile(
                    icon = Icons.Filled.PhotoCamera,
                    label = "Camera",
                    enabled = attachments.size < PrescriptionFileRules.MAX_FILES,
                    modifier = Modifier.weight(1f),
                ) {
                    replaceTargetId = null
                    launchCamera()
                }
                SourceTile(
                    icon = Icons.Filled.PictureAsPdf,
                    label = "PDF",
                    enabled = attachments.size < PrescriptionFileRules.MAX_FILES,
                    modifier = Modifier.weight(1f),
                ) {
                    replaceTargetId = null
                    pdfMultipleLauncher.launch(arrayOf("application/pdf"))
                }
            }
        }
        OutlinedButton(
            onClick = {
                replaceTargetId = null
                showSourcePicker = true
            },
            enabled = attachments.size < PrescriptionFileRules.MAX_FILES,
            modifier = Modifier.fillMaxWidth().heightIn(min = CityDimens.touchTarget),
            colors = ButtonDefaults.outlinedButtonColors(contentColor = CityGreen),
            shape = RoundedCornerShape(16.dp),
        ) {
            Icon(Icons.Filled.Add, contentDescription = null, Modifier.size(18.dp))
            Spacer(Modifier.width(6.dp))
            Text(
                if (attachments.isEmpty()) "Add prescription"
                else "Add another prescription file"
            )
        }
        if (attachments.size >= PrescriptionFileRules.MAX_FILES) {
            Text(
                "Maximum ${PrescriptionFileRules.MAX_FILES} files attached. " +
                    "Remove one to attach a different file.",
                fontSize = 12.sp, color = CityMuted,
            )
        }

        (cameraError ?: error)?.let { message ->
            Row(verticalAlignment = Alignment.Top) {
                Text(
                    message,
                    color = MaterialTheme.colorScheme.error,
                    fontSize = 13.sp,
                    modifier = Modifier.weight(1f),
                )
                TextButton(onClick = {
                    cameraError = null
                    onClearError()
                }) { Text("Dismiss") }
            }
        }
    }

    if (showSourcePicker) {
        AlertDialog(
            onDismissRequest = {
                showSourcePicker = false
                replaceTargetId = null
            },
            title = {
                Text(
                    if (replaceTargetId != null) "Replace prescription file"
                    else "Add prescription"
                )
            },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(
                        onClick = {
                            showSourcePicker = false
                            launchCamera()
                        },
                        modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp),
                        shape = RoundedCornerShape(16.dp),
                    ) {
                        Icon(Icons.Filled.PhotoCamera, contentDescription = null)
                        Spacer(Modifier.width(8.dp))
                        Text("Take photo")
                    }
                    OutlinedButton(
                        onClick = {
                            showSourcePicker = false
                            val request = PickVisualMediaRequest(
                                ActivityResultContracts.PickVisualMedia.ImageOnly
                            )
                            if (replaceTargetId != null) {
                                gallerySingleLauncher.launch(request)
                            } else {
                                galleryMultipleLauncher.launch(request)
                            }
                        },
                        modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp),
                        shape = RoundedCornerShape(16.dp),
                    ) {
                        Icon(Icons.Filled.PhotoLibrary, contentDescription = null)
                        Spacer(Modifier.width(8.dp))
                        Text("Choose from gallery")
                    }
                    OutlinedButton(
                        onClick = {
                            showSourcePicker = false
                            if (replaceTargetId != null) {
                                pdfSingleLauncher.launch(arrayOf("application/pdf"))
                            } else {
                                pdfMultipleLauncher.launch(arrayOf("application/pdf"))
                            }
                        },
                        modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp),
                        shape = RoundedCornerShape(16.dp),
                    ) {
                        Icon(Icons.Filled.PictureAsPdf, contentDescription = null)
                        Spacer(Modifier.width(8.dp))
                        Text("Attach PDF")
                    }
                }
            },
            confirmButton = {},
            dismissButton = {
                TextButton(onClick = {
                    showSourcePicker = false
                    replaceTargetId = null
                }) { Text("Cancel") }
            },
        )
    }
}

@Composable
private fun PrescriptionAttachmentRow(
    attachment: PrescriptionAttachment,
    onReplace: () -> Unit,
    onRemove: () -> Unit,
    onRetry: () -> Unit,
    onCancel: () -> Unit,
) {
    Surface(color = Color.White, shape = RoundedCornerShape(18.dp), shadowElevation = 2.dp) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(
                    Modifier.size(60.dp).clip(RoundedCornerShape(14.dp))
                        .background(if (attachment.isPdf) CityGoldSoft else CityGreenSoft),
                    contentAlignment = Alignment.Center,
                ) {
                    if (attachment.isPdf) {
                        Column(horizontalAlignment = Alignment.CenterHorizontally) {
                            Icon(
                                Icons.Filled.PictureAsPdf,
                                contentDescription = "PDF prescription",
                                tint = CityGold,
                                modifier = Modifier.size(24.dp),
                            )
                            Text("PDF", fontSize = 12.sp, fontWeight = FontWeight.Bold, color = CityGold)
                        }
                    } else {
                        AsyncImage(
                            model = Uri.parse(attachment.uri),
                            contentDescription = "Prescription preview: ${attachment.fileName}",
                            modifier = Modifier.fillMaxSize(),
                            contentScale = ContentScale.Crop,
                        )
                    }
                }
                Spacer(Modifier.width(10.dp))
                Column(Modifier.weight(1f)) {
                    Text(
                        attachment.fileName,
                        fontWeight = FontWeight.Bold, fontSize = 13.sp,
                        maxLines = 1, overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        "${PrescriptionFileRules.formatSize(attachment.sizeBytes)} · " +
                            attachment.contentType.substringAfter('/').uppercase(),
                        fontSize = 12.sp, color = CityMuted,
                    )
                    when (attachment.state) {
                        PrescriptionUploadState.UPLOADING -> Text(
                            "Uploading… ${attachment.progressPercent}%",
                            fontSize = 12.sp, color = CityGreen, fontWeight = FontWeight.Bold,
                        )
                        PrescriptionUploadState.UPLOADED -> Row(
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Icon(
                                Icons.Filled.CheckCircle, contentDescription = null,
                                tint = CityGreen, modifier = Modifier.size(15.dp),
                            )
                            Spacer(Modifier.width(4.dp))
                            Text(
                                "Uploaded", fontSize = 12.sp,
                                color = CityGreen, fontWeight = FontWeight.Bold,
                            )
                        }
                        PrescriptionUploadState.FAILED -> Row(
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Icon(
                                Icons.Filled.ErrorOutline, contentDescription = null,
                                tint = MaterialTheme.colorScheme.error,
                                modifier = Modifier.size(15.dp),
                            )
                            Spacer(Modifier.width(4.dp))
                            Text(
                                "Upload failed", fontSize = 12.sp,
                                color = MaterialTheme.colorScheme.error,
                                fontWeight = FontWeight.Bold,
                            )
                        }
                        PrescriptionUploadState.CANCELLED -> Text(
                            "Upload cancelled", fontSize = 12.sp,
                            color = CityMuted, fontWeight = FontWeight.Bold,
                        )
                    }
                }
            }

            if (attachment.state == PrescriptionUploadState.UPLOADING) {
                LinearProgressIndicator(
                    progress = { attachment.progressPercent / 100f },
                    modifier = Modifier.fillMaxWidth().height(6.dp)
                        .clip(RoundedCornerShape(50)),
                    color = CityGreen,
                    trackColor = CityGreenSoft,
                )
            }
            if (attachment.state == PrescriptionUploadState.FAILED) {
                attachment.error?.let {
                    Text(it, fontSize = 12.sp, color = MaterialTheme.colorScheme.error)
                }
            }

            Row(horizontalArrangement = Arrangement.End, modifier = Modifier.fillMaxWidth()) {
                when (attachment.state) {
                    PrescriptionUploadState.UPLOADING -> TextButton(onClick = onCancel) {
                        Icon(Icons.Filled.Close, contentDescription = null, Modifier.size(16.dp))
                        Spacer(Modifier.width(4.dp))
                        Text("Cancel upload")
                    }
                    PrescriptionUploadState.FAILED,
                    PrescriptionUploadState.CANCELLED -> TextButton(onClick = onRetry) {
                        Icon(Icons.Filled.Refresh, contentDescription = null, Modifier.size(16.dp))
                        Spacer(Modifier.width(4.dp))
                        Text("Retry")
                    }
                    PrescriptionUploadState.UPLOADED -> Unit
                }
                TextButton(onClick = onReplace) { Text("Replace") }
                TextButton(
                    onClick = onRemove,
                    colors = ButtonDefaults.textButtonColors(
                        contentColor = MaterialTheme.colorScheme.error
                    ),
                ) {
                    Icon(Icons.Filled.Delete, contentDescription = null, Modifier.size(16.dp))
                    Spacer(Modifier.width(4.dp))
                    Text("Remove")
                }
            }
        }
    }
}


@Composable
private fun SourceTile(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    label: String,
    enabled: Boolean,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    Surface(
        color = if (enabled) CityMint else CityGreenSoft.copy(alpha = 0.4f),
        shape = RoundedCornerShape(16.dp),
        modifier = modifier
            .height(88.dp)
            .clickable(enabled = enabled) { onClick() },
    ) {
        Column(
            Modifier.fillMaxSize().padding(10.dp),
            verticalArrangement = Arrangement.Center,
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Icon(icon, contentDescription = label, tint = CityGreen, modifier = Modifier.size(30.dp))
            Spacer(Modifier.height(6.dp))
            Text(label, fontWeight = FontWeight.ExtraBold, color = CityGreenDark)
        }
    }
}
