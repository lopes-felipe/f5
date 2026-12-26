import { Image, Pressable, ScrollView, View } from "react-native";
import { Icon } from "../../design/icons";
import { useTheme } from "../../design/theme";
import { radius, space } from "../../design/tokens";
import type { DraftImage } from "./photos";

/** A draft's photo thumbnails, each with a remove button unless `onRemove` is left out. */
export function DraftPhotos({
  images,
  onRemove,
  disabled,
}: {
  images: readonly DraftImage[];
  onRemove?: ((uploadId: string) => void) | undefined;
  disabled?: boolean | undefined;
}) {
  const palette = useTheme();
  if (!images.length) return null;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={{ gap: space.sm, padding: space.xs }}
    >
      {images.map((image, index) => (
        <View key={image.uploadId}>
          <View
            style={{
              width: 56,
              height: 56,
              borderRadius: radius.control,
              overflow: "hidden",
              backgroundColor: palette.secondary,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name="photo" size={18} color={palette.faintForeground} />
            {image.thumbnailUri ? (
              <Image
                source={{ uri: image.thumbnailUri }}
                accessibilityLabel={`Photo ${index + 1}`}
                style={{ position: "absolute", width: 56, height: 56 }}
              />
            ) : null}
          </View>
          {onRemove ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Remove photo ${index + 1}`}
              hitSlop={10}
              disabled={disabled}
              onPress={() => onRemove(image.uploadId)}
              style={{
                position: "absolute",
                top: -6,
                right: -6,
                width: 22,
                height: 22,
                borderRadius: 11,
                backgroundColor: palette.foreground,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Icon name="xmark" size={10} color={palette.background} weight="bold" />
            </Pressable>
          ) : null}
        </View>
      ))}
    </ScrollView>
  );
}
