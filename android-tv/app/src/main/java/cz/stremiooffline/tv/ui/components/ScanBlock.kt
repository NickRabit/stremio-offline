package cz.stremiooffline.tv.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.tv.material3.Text
import cz.stremiooffline.tv.ui.theme.Tokens

/** A picture to scan with the code to type under it, as on the web: what to do, the picture, the code, then the rest. */
@Composable
fun ScanBlock(
  lead: String,
  link: String,
  code: String,
  pictureTag: String,
  codeTag: String,
  modifier: Modifier = Modifier,
  rest: @Composable ColumnScope.() -> Unit = {},
) {
  Column(
    modifier.fillMaxWidth(),
    verticalArrangement = Arrangement.spacedBy(10.dp),
    horizontalAlignment = Alignment.CenterHorizontally,
  ) {
    ScanNote(lead)
    if (link.isNotBlank()) QrCode(link, Modifier.size(120.dp).testTag(pictureTag))
    val shape = RoundedCornerShape(8.dp)
    Text(
      code,
      modifier = Modifier
        .background(Color(0xFF0B1018), shape)
        .border(1.dp, Tokens.Line, shape)
        .padding(horizontal = 18.dp, vertical = 8.dp)
        .testTag(codeTag),
      color = Tokens.Text,
      fontSize = 24.sp,
      fontFamily = FontFamily.Monospace,
      fontWeight = FontWeight.ExtraBold,
      letterSpacing = 3.sp,
      maxLines = 1,
    )
    rest()
  }
}

@Composable
fun ScanNote(text: String, color: Color = Tokens.Muted) {
  Text(text, color = color, fontSize = 11.sp, lineHeight = 15.sp, textAlign = TextAlign.Center)
}
