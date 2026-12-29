import { CameraView, useCameraPermissions } from "expo-camera";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  View,
  Text,
  Alert,
  ActivityIndicator,
  Modal,
  Keyboard,
  AppState,
} from "react-native";
import { DeviceAccessDenied } from "@ezpos/pos-core";
import type { Reader } from "../platform/client";
import type { Product, Count } from "../platform/counts";
import { inventoryRefresh } from "../platform/inventoryRefresh";
import { RateLimited } from "../platform/syncThrottle";
import { Button, Field, ui, teal } from "./ui";

export default function Inventory({
  reader,
  onDenied,
  permissionDialog,
}: {
  reader: Reader;
  onDenied: () => void;
  permissionDialog: (open: boolean) => void;
}) {
  const drafts = reader.drafts!;
  const [query, setQuery] = useState("");
  const [list, setList] = useState<Product[]>([]);
  const [more, setMore] = useState(false);
  const [saved, setSaved] = useState<Count[]>([]);
  const [product, select] = useState<Product>();
  const [value, setValue] = useState("");
  const [permission, requestPermission] = useCameraPermissions();
  const [scanning, scan] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [stale, setStale] = useState(false);
  const [checked, setChecked] = useState<Date>();
  const refresh = useMemo(() => inventoryRefresh(reader.search), [reader]);
  const active = useRef(0);
  const cameraOpen = useRef(false);
  const [last, setLast] = useState({ text: "", barcode: false, pages: 1 });

  function readDrafts() {
    try {
      setSaved(drafts.list());
    } catch {
      setError("Could not read local counts. Check storage.");
    }
  }
  async function find(text: string, barcode = false, after = 0) {
    Keyboard.dismiss();
    const id = ++active.current;
    setLast({ text, barcode, pages: after ? last.pages + 1 : 1 });
    setError("");
    setLoading(true);
    setMore(false);
    select(undefined);
    if (!after) setList([]);
    try {
      const results = await reader.search(text, barcode, after);
      if (id !== active.current) return;
      setList((old) => (after ? [...old, ...results.items] : results.items));
      setMore(results.more);
      setChecked(new Date());
      setStale(false);
    } catch (e) {
      if (e instanceof RateLimited) refresh.defer(e.delay);
      if (id !== active.current) return;
      if (e instanceof DeviceAccessDenied) onDenied();
      else setStale(true);
    } finally {
      if (id === active.current) setLoading(false);
    }
  }
  useEffect(() => {
    void find("");
    readDrafts();
    return () => {
      active.current++;
      cameraOpen.current = false;
    };
  }, [reader]);
  useEffect(() => {
    if (loading || product || scanning || query !== last.text) return;
    const version = active.current;
    return refresh.watch(
      last,
      () => version === active.current && !cameraOpen.current &&
        AppState.currentState === "active",
      (result) => {
        setList(result.items);
        setMore(result.more);
        setChecked(new Date());
        setStale(false);
      },
      (e) => {
        if (e instanceof RateLimited) refresh.defer(e.delay);
        if (e instanceof DeviceAccessDenied) onDenied();
        else setStale(true);
      },
    );
  }, [last, loading, product, scanning, query, refresh, onDenied]);
  async function startScan() {
    try {
      if (!permission?.granted) {
        permissionDialog(true);
        const result = await requestPermission();
        if (!result.granted) {
          setError(
            "Camera unavailable. Type the barcode or product name instead.",
          );
          return;
        }
      }
      setError("");
      cameraOpen.current = true;
      scan(true);
    } catch {
      setError("Camera unavailable. Use product search.");
    } finally {
      permissionDialog(false);
    }
  }
  function stop() {
    cameraOpen.current = false;
    scan(false);
  }
  function save() {
    if (!product) return;
    try {
      drafts.save(product, value);
      select(undefined);
      setError("");
      readDrafts();
    } catch (e) {
      Alert.alert(
        "Count not saved",
        e instanceof Error && e.message.startsWith("Enter")
          ? e.message
          : "Check device storage and retry.",
      );
    }
  }
  return (
    <>
      <Text style={ui.heading}>Stock count</Text>
      <Text style={ui.detail}>
        Drafts stay on this device. They never change stock.
      </Text>
      {scanning ? (
        <View style={{ gap: 10 }}>
          <CameraView
            style={{ height: 230 }}
            barcodeScannerSettings={{
              barcodeTypes: [
                "ean13",
                "ean8",
                "upc_a",
                "upc_e",
                "code128",
                "code39",
                "itf14",
              ],
            }}
            onMountError={() => {
              stop();
              setError("Unable to open camera. Use search.");
            }}
            onBarcodeScanned={({ data }) => {
              if (!cameraOpen.current) return;
              stop();
              setQuery(data);
              void find(data, true);
            }}
          />
          <Button quiet title="Stop scanning" onPress={stop} />
        </View>
      ) : (
        <>
          <Field
            label="Product, SKU or barcode"
            value={query}
            maxLength={120}
            onChangeText={setQuery}
            onSubmitEditing={() => find(query)}
            returnKeyType="search"
          />
          <View style={ui.row}>
            <Button title="Search" onPress={() => find(query)} />
            <Button title="Scan barcode" quiet onPress={startScan} />
          </View>
        </>
      )}
      {error ? <Text style={ui.error}>{error}</Text> : null}
      {product ? (
        <Modal transparent onRequestClose={() => select(undefined)} visible>
          <View
            style={{
              flex: 1,
              backgroundColor: "#092a3377",
              padding: 20,
              paddingTop: 70,
            }}
          >
            <View
              style={[
                ui.card,
                { width: "100%", maxWidth: 500, alignSelf: "center" },
              ]}
            >
              <Text style={ui.heading}>{product.name}</Text>
              <Field
                label="Counted units"
                value={value}
                keyboardType="decimal-pad"
                onChangeText={setValue}
                onSubmitEditing={save}
                returnKeyType="done"
                autoFocus
              />
              <View style={ui.row}>
                <Button title="Save draft" onPress={save} />
                <Button
                  quiet
                  title="Cancel"
                  onPress={() => select(undefined)}
                />
              </View>
            </View>
          </View>
        </Modal>
      ) : null}
      {saved.length > 0 ? (
        <View style={ui.card}>
          <Text style={ui.heading}>Saved drafts · {saved.length}</Text>
          {saved.map((item) => (
            <View key={item.id} style={ui.row}>
              <View style={{ flex: 1 }}>
                <Text style={ui.label}>
                  {item.name} · #{item.id}
                </Text>
                <Text style={ui.detail}>
                  Count {item.counted} · Stock {item.quantity}
                </Text>
              </View>
              <Button
                title="Remove"
                quiet
                onPress={() =>
                  Alert.alert("Remove count?", item.name, [
                    { text: "Cancel" },
                    {
                      text: "Remove",
                      onPress: () => {
                        try {
                          drafts.remove(item.id);
                          readDrafts();
                        } catch {
                          setError("Could not remove draft.");
                        }
                      },
                    },
                  ])
                }
              />
            </View>
          ))}
        </View>
      ) : null}
      <Text style={ui.heading}>Variants</Text>
      {loading ? <ActivityIndicator color={teal} /> : null}
      {!loading && stale ? (
        <Text style={ui.error}>
          Stock unavailable. Quantities may be outdated. Retry online or review saved drafts.
        </Text>
      ) : !loading && checked ? (
        <Text style={ui.detail}>
          {list.length ? "Stock checked at " + checked.toLocaleTimeString() : "No matching variant at this branch."}
        </Text>
      ) : null}
      {list.map((item) => (
        <View key={item.id} style={[ui.card, ui.row]}>
          <View style={{ flex: 1 }}>
            <Text style={ui.heading}>{item.name}</Text>
            <Text style={ui.detail}>
              {item.sku || "#" + item.id}
              {item.barcode ? " · " + item.barcode : ""}
            </Text>
            <Text style={ui.label}>On hand {item.quantity}</Text>
          </View>
          <Button
            title="Count"
            quiet
            onPress={() => {
              select(item);
              setValue(saved.find((row) => row.id === item.id)?.counted ?? "");
            }}
          />
        </View>
      ))}
      {more ? (
        <Button
          quiet
          title="Load more"
          onPress={() =>
            find(
              last.text,
              last.barcode,
              list[list.length - 1].id,
            )
          }
        />
      ) : null}
    </>
  );
}
