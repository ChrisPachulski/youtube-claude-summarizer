-- Load the unpacked extension into a Chromium browser on macOS by driving its own
-- extensions page, the same clicks a person makes: Developer mode on, Load unpacked,
-- choose the folder. Chrome and Brave only install unpacked extensions this way.
--
-- osascript load_unpacked_macos.applescript "Brave Browser" brave /path/to/extension
-- osascript load_unpacked_macos.applescript "Google Chrome" chrome /path/to/extension
--
-- Needs Accessibility permission for the app running osascript (Terminal), and an
-- unlocked screen. Prints "loaded" or raises an error.

on findButton(appName, wanted)
	tell application "System Events" to tell process appName
		repeat with e in (entire contents of window 1)
			try
				if role of e is "AXButton" and name of e is wanted then return contents of e
			end try
		end repeat
	end tell
	return missing value
end findButton

on devModeToggle(appName)
	tell application "System Events" to tell process appName
		set els to entire contents of window 1
		set labelY to missing value
		repeat with e in els
			try
				if role of e is "AXStaticText" and value of e is "Developer mode" then
					set labelY to item 2 of (position of e as list)
					exit repeat
				end if
			end try
		end repeat
		if labelY is missing value then return missing value
		repeat with e in els
			try
				if role of e is "AXCheckBox" then
					set y to item 2 of (position of e as list)
					if (y - labelY) < 20 and (labelY - y) < 20 then return contents of e
				end if
			end try
		end repeat
	end tell
	return missing value
end devModeToggle

on pressControl(appName, control)
	tell application "System Events" to tell process appName
		set frontmost to true
		set focused of control to true
		delay 0.3
		keystroke space
	end tell
end pressControl

on run argv
	set appName to item 1 of argv
	set urlScheme to item 2 of argv
	set extPath to item 3 of argv
	do shell script "open -a " & quoted form of appName
	delay 3
	tell application "System Events" to tell process appName
		set frontmost to true
		try
			set value of attribute "AXManualAccessibility" to true
		end try
		if (count of windows) = 0 then
			keystroke "n" using command down
			delay 1.5
		end if
		keystroke "t" using command down
		delay 0.8
		keystroke urlScheme & "://extensions/"
		key code 36
		delay 3
	end tell
	set loadButton to my findButton(appName, "Load unpacked")
	if loadButton is missing value then
		set toggle to my devModeToggle(appName)
		if toggle is missing value then error "Developer mode switch not found"
		my pressControl(appName, toggle)
		delay 2.5
		set loadButton to my findButton(appName, "Load unpacked")
	end if
	if loadButton is missing value then error "Load unpacked button not found"
	my pressControl(appName, loadButton)
	delay 2.5
	tell application "System Events" to tell process appName
		keystroke "g" using {command down, shift down}
		delay 1.2
		keystroke extPath
		delay 0.6
		key code 36
		delay 1.5
		key code 36
		delay 3
		keystroke "w" using command down
		try
			set value of attribute "AXManualAccessibility" to false
		end try
	end tell
	return "loaded"
end run
