import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  AppState,
  Image,
  Linking,
  ScrollView,
  StatusBar,
  Text,
  View,
} from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { DeviceAccessDenied } from "@ezpos/pos-core";
import { endHardwareSession } from "../src/platform/register/hardware";
import {
  branches,
  connect,
  customer,
  server,
  signOut,
  type Reader,
  type Mode,
  Rejected,
  type Branch,
} from "../src/platform/client";
import { OverviewPanel } from "../src/features/Overview";
import Register from "../src/features/Register";
import Inventory from "../src/features/Inventory";
import { Button, Field, ui, teal } from "../src/features/ui";

export default function App() {
  const [pairing, setPairing] = useState<Branch | null>(null);
  const [station, setStation] = useState("");
  const [code, setCode] = useState("");
  const [bn, setBn] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [options, setOptions] = useState<Branch[]>([]);
  const [reader, setReader] = useState<Reader | null>(null);
  const [stock, setStock] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [locked, setLocked] = useState(false);
  const requestingCamera = useRef(false);
  const suspended = useRef(false);
  const working = useRef(false);
  let origin = "";
  try {
    origin = server();
  } catch {}
  const run = async (action: () => Promise<void>) => {
    if (working.current) return;
    working.current = true;
    setError("");
    setBusy(true);
    try {
      await action();
    } catch (e) {
      setError(
        e instanceof DeviceAccessDenied || e instanceof Rejected
          ? e.message
          : "Unable to verify this device. Check the server, connection and local storage.",
      );
    } finally {
      working.current = false;
      setBusy(false);
    }
  };
  const verify = (branch?: Branch, mode: Mode = "reader") =>
    run(async () => {
      setReader(null);
      setLocked(true);
      try {
        const next = await connect(
          branch
            ? { branch, mode, login: { email: email.trim(), password } }
            : undefined,
        );
        setReader(next);
        setStock(false);
        setLocked(false);
      } catch (e) {
        if (e instanceof DeviceAccessDenied) {
          await signOut().catch(() => {});
          setLocked(false);
        }
        throw e;
      } finally {
        setPassword("");
        setCode("");
        setStation("");
        setPairing(null);
        setOptions([]);
      }
    });
  useEffect(() => {
    void verify();
    const listener = AppState.addEventListener("change", (state) => {
      // Android's permission sheet can pause the Activity without leaving the app.
      if (requestingCamera.current) return;
      if (state === "background") {
        endHardwareSession();
        suspended.current = true;
        setReader(null);
        setPassword("");
        setOptions([]);
        setLocked(true);
      }
      if (state === "active" && suspended.current) {
        suspended.current = false;
        void verify();
      }
    });
    return () => listener.remove();
  }, []);
  const leave = () =>
    run(async () => {
      setReader(null);
      setOptions([]);
      setPassword("");
      setLocked(true);
      try {
        await signOut();
      } catch {
        setError(
          "Remote sign-out was not confirmed. Review installed apps on the original server.",
        );
      } finally {
        setLocked(false);
      }
    });
  if (reader?.register && !busy)
    return (
      <SafeAreaProvider>
        <SafeAreaView style={ui.frame}>
          <Register
            api={reader.register}
            summary={reader.summary}
            bn={bn}
            changeLanguage={() => setBn(!bn)}
            onLeave={leave}
            refresh={() => verify()}
            permissionDialog={(open) => {
              requestingCamera.current = open;
            }}
          />
        </SafeAreaView>
      </SafeAreaProvider>
    );
  return (
    <SafeAreaProvider>
      <SafeAreaView style={ui.frame}>
        <StatusBar barStyle="dark-content" backgroundColor="#f4f7f7" />
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={ui.content}
        >
          <View style={[ui.row, { justifyContent: "space-between" }]}>
            <View style={ui.row}>
              <Image source={require("../assets/ezpos.png")} style={{ width: 32, height: 32 }} accessible={false} />
              <Text style={ui.brand}>ezPos</Text>
            </View>
            {reader ? (
              <Button title="Sign out" quiet onPress={leave} />
            ) : (
              <Text style={ui.label}>{customer ? (customer.rehearsal ? "PREVIEW" : "Android") :
                process.env.EXPO_PUBLIC_EZPOS_EDITION === "D01" ? "D01 LAB" : "ANDROID PILOT"}</Text>
            )}
          </View>
          {error ? (
            <Text accessibilityRole="alert" style={ui.error}>
              {error}
            </Text>
          ) : null}
          {customer?.rehearsal ? (
            <Text style={ui.detail}>Preview build. Sign-in and sales are disabled.</Text>
          ) : !origin ? (
            <Text style={ui.error}>
              This build needs a trusted HTTPS API origin.
            </Text>
          ) : busy ? (
            <ActivityIndicator size="large" color={teal} />
          ) : locked ? (
            <>
              <Text style={ui.heading}>Verify branch access</Text>
              <Button title="Reconnect" onPress={() => verify()} />
              <Button quiet title="Sign out" onPress={leave} />
            </>
          ) : reader ? (
            <>
              <View style={{ gap: 4 }}>
                <Text style={ui.title}>{reader.summary.branch}</Text>
                <Text style={ui.label}>{reader.summary.business}</Text>
              </View>
              <View style={[ui.row, { justifyContent: "space-between" }]}>
                <Text style={[ui.detail, { flex: 1 }]}>
                  Last sync ·{" "}
                  {new Date(reader.summary.refreshedAt).toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                    timeZone: reader.summary.timezone,
                  })}
                  {"\n"}
                  {reader.summary.timezone}
                </Text>
                <Button title="Refresh" quiet onPress={() => verify()} />
              </View>
              {reader.drafts ? (
                <View style={ui.row}>
                  <Button
                    title="Overview"
                    quiet={stock}
                    onPress={() => setStock(false)}
                  />
                  <Button
                    title="Inventory"
                    quiet={!stock}
                    onPress={() => setStock(true)}
                  />
                </View>
              ) : null}
              {reader.drafts && <Text style={ui.detail}>
                {bn ? "বিক্রি করতে সাইন আউট করুন। আবার সাইন ইন করে ফোন রেজিস্টার বেছে নিন।"
                    : "Overview is for viewing stock. To sell, sign out and choose phone checkout when you sign in."}
              </Text>}
              {stock && reader.drafts ? (
                <Inventory
                  reader={reader}
                  onDenied={() => verify()}
                  permissionDialog={(open) => {
                    requestingCamera.current = open;
                  }}
                />
              ) : (
                <OverviewPanel data={reader.summary} />
              )}
            </>
          ) : options.length ? (
            <>
              <Text style={ui.title}>
                {bn ? "শাখা নির্বাচন" : "Choose your branch"}
              </Text>
              <Button
                quiet
                title={bn ? "English" : "বাংলা"}
                onPress={() => setBn(!bn)}
              />
              {options.map((b) => (
                <View key={b.businessId + "-" + b.locationId} style={ui.card}>
                  <Text style={ui.label}>
                    {b.business} · #{b.businessId}
                  </Text>
                  {b.checkout && b.assignedTill ? (
                    <Button
                      title={(bn ? "বিক্রি করুন · কাউন্টার #" : "Sell on this phone · Counter #") + b.assignedTill}
                      onPress={() => verify(b, { terminalId: b.assignedTill! })}
                    />
                  ) : null}
                  <Button
                    quiet={!!b.checkout}
                    title={
                      b.branch +
                      " · #" +
                      b.locationId +
                      (bn ? " · শুধু তথ্য দেখুন" : " · Overview (view only)")
                    }
                    onPress={() => verify(b)}
                  />
                  {b.checkout ? (
                    <Button
                      quiet={!!b.assignedTill}
                      title={b.assignedTill ? (bn ? "রেজিস্টার সেটিংস" : "Register setup") : (bn ? "ফোনে বিক্রি করুন" : "Phone register · Sell here")}
                      onPress={() => {
                        setPairing(b);
                        setCode("");
                        setStation("");
                      }}
                    />
                  ) : null}
                  {pairing === b ? (
                    <View style={{ gap: 10 }}>
                      {b.canSetup ? (
                        <>
                          <Text style={ui.detail}>
                            {bn
                              ? "মালিকের জন্য নতুন কাউন্টার ও ক্যাশ রেজিস্টার তৈরি হবে অথবা আগেরটি খুলবে।"
                              : "Owner setup creates a dedicated terminal and drawer or resumes this phone’s assignment."}
                          </Text>
                          <Button
                            title={
                              bn
                                ? "আমার ফোন ব্যবহার করুন"
                                : "Use my phone as a till"
                            }
                            onPress={() => verify(b, "setup")}
                          />
                        </>
                      ) : null}
                      <Text style={ui.detail}>
                        {bn
                          ? "কর্মীর জন্য নির্ধারিত কাউন্টার"
                          : "Staff with a manager-assigned terminal"}
                      </Text>
                      <Field
                        label={bn ? "টার্মিনাল আইডি" : "Terminal ID"}
                        keyboardType="number-pad"
                        value={station}
                        onChangeText={setStation}
                      />
                      <Field
                        label={
                          bn
                            ? "প্রথমবারের কোড"
                            : "Pairing code · first use only"
                        }
                        value={code}
                        secureTextEntry
                        onChangeText={setCode}
                      />
                      <Button
                        title={bn ? "কাউন্টার খুলুন" : "Use assigned till"}
                        disabled={
                          !/^[1-9]\d{0,9}$/.test(station) ||
                          (!!code && !/^[a-f\d]{20}$/i.test(code.trim()))
                        }
                        onPress={() =>
                          verify(b, {
                            terminalId: Number(station),
                            code: code.trim(),
                          })
                        }
                      />
                    </View>
                  ) : null}
                </View>
              ))}
              <Button
                title="Back"
                quiet
                onPress={() => {
                  setOptions([]);
                  setPassword("");
                }}
              />
            </>
          ) : (
            <>
              <Text style={ui.title}>Sign in to your shop</Text>
              <Text style={ui.detail}>{customer ? "Use your ezPos website account. Choose your branch after signing in." : origin}</Text>
              <View style={[ui.card, { gap: 18 }]}>
                <Field
                  label="Email address"
                  value={email}
                  keyboardType="email-address"
                  autoComplete="email"
                  onChangeText={setEmail}
                />
                <Field
                  label="Password"
                  secureTextEntry
                  value={password}
                  maxLength={128}
                  autoComplete="current-password"
                  onChangeText={setPassword}
                />
                <Button
                  title="Continue"
                  disabled={!email.trim() || !password}
                  onPress={() =>
                    run(async () => {
                      const rows = await branches({
                        email: email.trim(),
                        password,
                      });
                      if (!rows.length) {
                        setError(customer ? "Finish setting up your shop on the website or ask the owner for branch access." : "No active branches assigned.");
                        setPassword("");
                      }
                      setOptions(rows);
                    })
                  }
                />
                {customer && <>
                  <Button quiet title="Create a shop" onPress={() => {
                    setPassword("");
                    void Linking.openURL(customer!.site + "/sign-up")
                      .catch(() => setError("Open " + customer!.site + "/sign-up in your browser."));
                  }} />
                  <Button quiet title="Forgot password?" onPress={() => {
                    setPassword("");
                    void Linking.openURL(customer!.site + "/forgot-password")
                      .catch(() => setError("Open " + customer!.site + "/forgot-password in your browser."));
                  }} />
                </>}
              </View>
            </>
          )}
        </ScrollView>
      </SafeAreaView>
    </SafeAreaProvider>
  );
}
